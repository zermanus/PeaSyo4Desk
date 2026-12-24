import {
    app as ElectronApp,
    screen,
    BrowserWindow,
    BrowserWindowConstructorOptions,
} from 'electron'
import Store from 'electron-store'
import fs from 'node:fs'
import path from 'node:path'

const resolveWindowIconPath = (): string | undefined => {
    if (process.platform !== 'win32') {
        return undefined
    }

    const candidatePaths = ElectronApp.isPackaged
        ? [
            path.join(process.resourcesPath, 'icon.ico'),
            path.join(process.resourcesPath, 'resources', 'icon.ico'),
            path.join(path.dirname(process.execPath), 'resources', 'icon.ico'),
            path.join(ElectronApp.getAppPath(), '..', 'icon.ico'),
            path.join(ElectronApp.getAppPath(), '..', 'resources', 'icon.ico'),
        ]
        : [
            path.resolve(ElectronApp.getAppPath(), 'resources', 'icon.ico'),
            path.resolve(__dirname, '..', '..', 'resources', 'icon.ico'),
        ]

    return Array.from(new Set(candidatePaths)).find(candidatePath => fs.existsSync(candidatePath))
}

export default (windowName: string, options: BrowserWindowConstructorOptions): BrowserWindow => {
    const key = 'window-state'
    const name = `window-state-v2-${windowName}`
    const store = new Store({ name })
    const defaultSize = {
        width: options.width,
        height: options.height,
    }
    let state = {}

    const restore = () => store.get(key, defaultSize)

    const getCurrentPosition = () => {
        win.removeMenu()
        const position = win.getPosition()
        const size = win.getSize()
        return {
            x: position[0],
            y: position[1],
            width: size[0],
            height: size[1],
        }
    }

    const windowWithinBounds = (windowState, bounds) => {
        return (
            windowState.x >= bounds.x &&
      windowState.y >= bounds.y &&
      windowState.x + windowState.width <= bounds.x + bounds.width &&
      windowState.y + windowState.height <= bounds.y + bounds.height
        )
    }

    const resetToDefaults = () => {
        const workArea = screen.getPrimaryDisplay().workArea
        const width = Math.min(defaultSize.width || workArea.width, workArea.width)
        const height = Math.min(defaultSize.height || workArea.height, workArea.height)
        return {
            width,
            height,
            x: workArea.x + Math.max(0, Math.round((workArea.width - width) / 2)),
            y: workArea.y + Math.max(0, Math.round((workArea.height - height) / 2)),
        }
    }

    const ensureVisibleOnSomeDisplay = windowState => {
        const matchingDisplay = screen.getAllDisplays().find(display => {
            return windowWithinBounds(windowState, display.bounds)
        })
        if (!matchingDisplay) {
            // Window is partially or fully not visible now.
            // Reset it to safe defaults clamped to primary display workArea.
            return resetToDefaults()
        }
        // Clamp window dimensions to workArea so 150% DPI handhelds (e.g. ROG Ally 1280x720)
        // never overflow vertically off-screen.
        const workArea = matchingDisplay.workArea
        const width = Math.min(Number(windowState.width) || defaultSize.width || workArea.width, workArea.width)
        const height = Math.min(Number(windowState.height) || defaultSize.height || workArea.height, workArea.height)
        const x = Math.max(workArea.x, Math.min(Number(windowState.x) || workArea.x, workArea.x + workArea.width - width))
        const y = Math.max(workArea.y, Math.min(Number(windowState.y) || workArea.y, workArea.y + workArea.height - height))
        return { x, y, width, height }
    }

    const saveState = () => {
        if (!win.isMinimized() && !win.isMaximized()) {
            Object.assign(state, getCurrentPosition())
        }
        store.set(key, state)
    }

    state = ensureVisibleOnSomeDisplay(restore())

    const browserOptions: BrowserWindowConstructorOptions = {
        ...options,
        ...state,
        icon: options.icon ?? resolveWindowIconPath(),
        webPreferences: {
            // nodeIntegration: true,
            // contextIsolation: false,
            nodeIntegration: false,
            contextIsolation: true,
            enableBlinkFeatures: '',
            sandbox: false,
            preload: path.join(__dirname, 'preload.js'),
            ...options.webPreferences,
        },
        autoHideMenuBar: true,
    }
    const win = new BrowserWindow(browserOptions)

    win.on('close', saveState)

    return win
}
