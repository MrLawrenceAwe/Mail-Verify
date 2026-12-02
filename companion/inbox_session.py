"""Connect to Yahoo IMAP and maintain a bounded inbox scan."""

import imaplib
import re
import ssl
import socket
import threading
import time

from code_extraction import extract_code_details
from link_extraction import (
    extract_confirmation_or_signin_link_details,
    extract_password_reset_link_details,
)
from errors import UserError

MAIL_EXTRACTORS = {
    "codes": extract_code_details,
    "confirmationOrSignInLinks": extract_confirmation_or_signin_link_details,
    "passwordResetLinks": extract_password_reset_link_details,
}

MAX_MESSAGE_AGE_SECONDS = 600
MAX_FUTURE_SKEW_SECONDS = 120
MESSAGE_BATCH_SIZE = 5
MAX_CANDIDATE_MESSAGES = 30
NEWEST_OVERALL_COUNT = 5
DISTINCT_SENDER_LIMIT = 5
MAX_MESSAGE_BYTES = 1_000_000


def is_fresh_result(item, now):
    return 0 <= now - item["receivedAt"] / 1000 <= MAX_MESSAGE_AGE_SECONDS


def message_uid(metadata):
    """Read the UID from an IMAP metadata line or body-fetch header."""
    match = re.search(rb"\bUID (\d+)\b", metadata)
    return int(match.group(1)) if match else None


def parse_candidate_metadata(rows):
    metadata = {}
    for row in rows:
        if not isinstance(row, bytes):
            continue
        uid = message_uid(row)
        date = imaplib.Internaldate2tuple(row)
        size = re.search(rb"\bRFC822.SIZE (\d+)\b", row)
        if uid is not None and date and size:
            metadata[uid] = (time.mktime(date), int(size.group(1)))
    return metadata


class DeadlineIMAPConnection(imaplib.IMAP4_SSL):
    """Apply the current scan budget to each blocking IMAP read."""

    def __init__(self, *args, deadline=None, **kwargs):
        self._deadline = deadline
        self._deadline_timer = None
        super().__init__(*args, **kwargs)

    @property
    def deadline(self):
        return self._deadline

    @deadline.setter
    def deadline(self, value):
        if self._deadline_timer:
            self._deadline_timer.cancel()
            self._deadline_timer = None
        self._deadline = value
        if value is not None:
            self._deadline_timer = threading.Timer(
                max(0, value - time.monotonic()), self._interrupt_read
            )
            self._deadline_timer.daemon = True
            self._deadline_timer.start()

    def open(self, *args, **kwargs):
        super().open(*args, **kwargs)
        self.deadline = self._deadline

    def _interrupt_read(self):
        # shutdown wakes a blocked read even if Yahoo keeps trickling bytes.
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def shutdown(self):
        self.deadline = None
        super().shutdown()

    def _apply_timeout(self):
        if self.deadline is not None:
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise UserError("Yahoo took too long to respond. Try checking again.")
            self.sock.settimeout(min(15, remaining))
        else:
            self.sock.settimeout(15)

    def read(self, size):
        self._apply_timeout()
        return super().read(size)

    def readline(self):
        self._apply_timeout()
        return super().readline()


def connect_imap(credentials, deadline=None):
    connection = DeadlineIMAPConnection(
        "imap.mail.yahoo.com", 993, ssl_context=ssl.create_default_context(),
        timeout=min(15, max(0.001, deadline - time.monotonic())) if deadline else 15,
        deadline=deadline
    )
    try:
        connection.login(credentials["email"], credentials["password"])
        return connection
    except Exception:
        try:
            connection.shutdown()
        except Exception:
            pass
        raise


class InboxSession:
    def __init__(self, credentials, mail_type="codes"):
        self.deadline = None
        self.extract_item = MAIL_EXTRACTORS[mail_type]
        self.credentials = credentials
        self.connection = None
        self.discovery_cursor_uid = None
        self.results_by_uid = {}
        self.pending_metadata_uids = set()
        # Map deferred body UIDs to their arrival times in Unix seconds.
        self.pending_body_arrivals = {}
        self.initial_processed_body_uids = set()

    def close(self):
        connection, self.connection = self.connection, None
        self.discovery_cursor_uid = None
        self.results_by_uid.clear()
        self.pending_metadata_uids.clear()
        self.pending_body_arrivals.clear()
        self.initial_processed_body_uids.clear()
        if connection:
            try:
                connection.shutdown()
            except (OSError, imaplib.IMAP4.error):
                pass

    def _fetch_initial_metadata(self):
        # Refresh the count on retries: a message may have been deleted
        # between SELECT and the previous sequence-number FETCH.
        status, count = self.connection.select("INBOX", readonly=True)
        if status != "OK":
            raise UserError("Yahoo could not open your inbox. Try checking again.")
        message_count = int(count[0])
        # Sequence numbers bound the first scan to the newest messages.
        if not message_count:
            self.discovery_cursor_uid = 0
            return {}
        first = max(1, message_count - MAX_CANDIDATE_MESSAGES + 1)
        status, rows = self.connection.fetch(
            f"{first}:{message_count}", "(UID INTERNALDATE RFC822.SIZE)"
        )
        if status != "OK":
            raise UserError("Yahoo could not inspect recent messages. Try checking again.")
        metadata_by_uid = parse_candidate_metadata(rows)
        # A successful FETCH can still omit a message. Repeat the bounded
        # first scan on the next poll before advancing past its UID.
        # Bodies already processed during those retries must not jump
        # ahead of deferred or missing bodies again.
        unprocessed = {
            uid: details for uid, details in metadata_by_uid.items()
            if uid not in self.initial_processed_body_uids
        }
        if len(metadata_by_uid) == message_count - first + 1:
            self.discovery_cursor_uid = max(metadata_by_uid)
            self.initial_processed_body_uids.clear()
        return unprocessed

    def _fetch_candidate_metadata(self):
        if self.discovery_cursor_uid is None:
            return self._fetch_initial_metadata()

        status, data = self.connection.uid(
            "search", None, "UID", f"{self.discovery_cursor_uid + 1}:*"
        )
        if status != "OK":
            raise UserError("Yahoo could not search your inbox. Try checking again.")
        # UID ranges ending in * can return the previous last UID.
        all_uids = [uid for value in data[0].split() if (uid := int(value)) > self.discovery_cursor_uid]
        self.pending_metadata_uids.update(all_uids[-MAX_CANDIDATE_MESSAGES:])
        # A successful UID FETCH may omit a message temporarily. Keep those
        # UIDs queued so advancing discovery_cursor_uid cannot make them disappear.
        self.pending_metadata_uids = set(
            sorted(self.pending_metadata_uids, reverse=True)[:MAX_CANDIDATE_MESSAGES]
        )
        if all_uids:
            self.discovery_cursor_uid = all_uids[-1]
        if not self.pending_metadata_uids:
            return {}
        uids = sorted(self.pending_metadata_uids, reverse=True)
        status, rows = self.connection.uid(
            "fetch", b",".join(str(uid).encode() for uid in uids), "(UID INTERNALDATE RFC822.SIZE)"
        )
        if status != "OK":
            raise UserError("Yahoo could not inspect recent messages. Try checking again.")
        metadata_by_uid = parse_candidate_metadata(rows)
        self.pending_metadata_uids.difference_update(metadata_by_uid)
        return metadata_by_uid

    def _eligible_arrival_times(self, metadata_by_uid, now):
        return {
            uid: min(received, now)
            for uid, (received, size) in metadata_by_uid.items()
            if size <= MAX_MESSAGE_BYTES
            and -MAX_FUTURE_SKEW_SECONDS <= now - received <= MAX_MESSAGE_AGE_SECONDS
        }

    def _fetch_until_matching_batch(self, body_uids):
        # Process every downloaded body before returning a batch's results.
        # Older candidates stay unfetched until a later poll; empty batches
        # continue this check, with at most five bodies downloaded at a time.
        for start in range(0, len(body_uids), MESSAGE_BATCH_SIZE):
            batch = body_uids[start:start + MESSAGE_BATCH_SIZE]
            batch_has_results = False
            status, rows = self.connection.uid(
                "fetch", b",".join(str(uid).encode() for uid in batch), "(UID BODY.PEEK[])"
            )
            if status != "OK":
                raise UserError("Yahoo could not read recent messages. Try checking again.")
            bodies_by_uid = {}
            for entry in rows:
                if not isinstance(entry, tuple):
                    continue
                uid = message_uid(entry[0])
                if uid is not None:
                    bodies_by_uid[uid] = entry[1]
            for uid in batch:
                if uid not in bodies_by_uid:
                    # An OK fetch can omit a body. Try this UID again on the next poll.
                    continue
                received_at_seconds = self.pending_body_arrivals.pop(uid)
                result = self.extract_item(bodies_by_uid[uid])
                if self.discovery_cursor_uid is None:
                    self.initial_processed_body_uids.add(uid)
                    # The initial discovery window only includes the latest
                    # candidates, even if new mail arrives during retries.
                    if len(self.initial_processed_body_uids) > MAX_CANDIDATE_MESSAGES:
                        self.initial_processed_body_uids.remove(min(self.initial_processed_body_uids))
                if result:
                    result["receivedAt"] = int(received_at_seconds * 1000)
                    result["uid"] = uid
                    self.results_by_uid[uid] = result
                    batch_has_results = True
            if batch_has_results:
                return

    def _prune_pending_bodies(self, now):
        # Keep deferred work bounded, fresh, and behind newly arrived mail.
        newest_by_sender = self._newest_results_by_sender()
        cutoff = (
            (newest_by_sender[-1]["receivedAt"], newest_by_sender[-1]["uid"])
            if len(newest_by_sender) == DISTINCT_SENDER_LIMIT else None
        )
        newest_first = sorted(self.pending_body_arrivals.items(), reverse=True)
        pending = [
            (uid, received_at_seconds)
            for uid, received_at_seconds in newest_first
            if 0 <= now - received_at_seconds <= MAX_MESSAGE_AGE_SECONDS
            and (cutoff is None or (int(received_at_seconds * 1000), uid) > cutoff)
        ][:MAX_CANDIDATE_MESSAGES]
        self.pending_body_arrivals = dict(pending)
        return list(self.pending_body_arrivals)

    def scan_inbox(self):
        try:
            if self.connection is None:
                self.connection = connect_imap(self.credentials, deadline=self.deadline)
            else:
                self.connection.deadline = self.deadline
            metadata_by_uid = self._fetch_candidate_metadata()
            # Mail can arrive while IMAP is searching or fetching metadata.
            # Judge arrival times against the completed fetch, not scan start.
            now = time.time()
            self.results_by_uid = {
                uid: item
                for uid, item in self.results_by_uid.items()
                if is_fresh_result(item, now)
            }
            self.pending_body_arrivals.update(
                self._eligible_arrival_times(metadata_by_uid, now)
            )
            body_uids = self._prune_pending_bodies(now)
            self._fetch_until_matching_batch(body_uids)
            return self._select_and_prune_results()
        except Exception:
            self.close()
            raise

    def _newest_results(self):
        return sorted(
            self.results_by_uid.values(),
            key=lambda item: (item["receivedAt"], item["uid"]),
            reverse=True,
        )

    def _select_and_prune_results(self):
        # Retain the union of the five newest results and the newest result
        # from each of five distinct senders. Their overlap allows up to nine.
        newest = self._newest_results()
        newest_overall = newest[:NEWEST_OVERALL_COUNT]
        newest_by_sender = self._newest_results_by_sender(newest)
        retained_uids = {item["uid"] for item in (*newest_overall, *newest_by_sender)}
        results = [item for item in newest if item["uid"] in retained_uids]
        self.results_by_uid = {item["uid"]: item for item in results}
        return results

    def _newest_results_by_sender(self, newest=None):
        if newest is None:
            newest = self._newest_results()
        senders = set()
        distinct = []
        for item in newest:
            sender = item.get("sender", "").strip().lower()
            key = sender if sender else item["uid"]
            if key in senders:
                continue
            senders.add(key)
            distinct.append(item)
            if len(distinct) == DISTINCT_SENDER_LIMIT:
                break
        return distinct
