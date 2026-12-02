export function createMockInlineRuntime(check) {
  return {
    connect({ name }) {
      let onMessage,
        onDisconnect,
        disconnected = false;
      return {
        onMessage: {
          addListener(fn) {
            onMessage = fn;
          },
        },
        onDisconnect: {
          addListener(fn) {
            onDisconnect = fn;
          },
        },
        postMessage({ mailType, collectOnly }) {
          if (name !== "mail-verify-inline")
            throw new Error("Unexpected port name.");
          Promise.resolve(check(mailType, collectOnly)).then(
            (response) => {
              if (!disconnected) onMessage(response);
            },
            () => {
              if (!disconnected) onDisconnect();
            },
          );
        },
        disconnect() {
          disconnected = true;
        },
      };
    },
  };
}

export function createPreviewInlineRuntime(expectedMailType, getItem) {
  return createMockInlineRuntime((mailType) => {
    if (mailType !== expectedMailType)
      return {
        ok: false,
        error: `Preview expected ${expectedMailType} but received ${mailType}.`,
      };
    return { ok: true, [mailType]: [getItem()], scanPending: false };
  });
}
