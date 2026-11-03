// BEGIN Bitburner AI assistant
contextBridge.exposeInMainWorld("BitburnerAIBridge", {
  request: (method, value) => {
    if (!["config:get", "config:save", "chat", "test", "cancel", "session:list", "session:create", "session:get", "session:save", "session:delete", "session:restore"].includes(method)) return Promise.reject(new Error("Unsupported assistant operation"));
    return ipcRenderer.invoke("bitburner-ai:request", method, value);
  },
});
// END Bitburner AI assistant
