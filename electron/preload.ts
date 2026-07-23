import { ipcRenderer, contextBridge } from 'electron'

// --------- Expose some API to the Renderer process ---------
contextBridge.exposeInMainWorld('ipcRenderer', {
  on(...args: Parameters<typeof ipcRenderer.on>) {
    const [channel, listener] = args
    return ipcRenderer.on(channel, (event, ...args) => listener(event, ...args))
  },
  off(...args: Parameters<typeof ipcRenderer.off>) {
    const [channel, ...omit] = args
    return ipcRenderer.off(channel, ...omit)
  },
  send(...args: Parameters<typeof ipcRenderer.send>) {
    const [channel, ...omit] = args
    return ipcRenderer.send(channel, ...omit)
  },
  invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
    const [channel, ...omit] = args
    return ipcRenderer.invoke(channel, ...omit)
  },
})

// --------- Roven API ---------
contextBridge.exposeInMainWorld('roven', {
  /** 选择文件夹，返回绝对路径或 null */
  selectFolder: (): Promise<string | null> => ipcRenderer.invoke('select-folder'),
  /** 使用系统默认浏览器打开外部链接 */
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('open-external', url),
})
