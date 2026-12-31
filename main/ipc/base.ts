import type { IpcMainEvent, WebContents } from 'electron'
import Application from '../application'

interface EventArgs {
    action: string;
    id: number;
    data: any;
    error?: any;
}

export default class IpcBase {
    _application:Application

    constructor(application:Application){
        this._application = application
    }

    onEvent(channel: string, event: IpcMainEvent, args:EventArgs){
        const target = event?.sender
        this._application.log('Ipc:Recv', 'Received event: ['+channel+']', args)
        if(typeof this[args.action] === 'function') {
            const hasData =
                args.data !== undefined &&
                args.data !== null &&
                (typeof args.data !== 'object' || Object.keys(args.data).length > 0)
            const response = hasData ? this[args.action](args.data) : this[args.action]()
            Promise.resolve(response).then((result) => {
                this.send(channel, {
                    action: args.action,
                    id: args.id,
                    data: result,
                }, target)
            }).catch((error) => {
                console.log('ERROR: IPC communication error from backend:', error)
                this.send(channel, {
                    action: args.action,
                    id: args.id,
                    data: {},
                    error: error,
                }, target)
            })

        } else {
            this._application.log('Ipc', 'ERROR: Action was not found:', args.action, 'on channel', channel)
            this.send(channel, {
                action: args.action,
                id: args.id,
                data: {},
                error: 'IPC action failure. Action was not found: '+channel+':'+args.action,
            }, target)
        }
    }

    send(channel: string, args:EventArgs, target?: WebContents){
        this._application.log('Ipc:Send', 'Sending event: ['+channel+']', JSON.stringify(args))
        const recipient = target ?? this._application._mainWindow?.webContents
        if (!recipient || recipient.isDestroyed()) {
            return
        }
        recipient.send(channel, {
            action: args.action,
            id: args.id,
            data: args.data,
            error: args.error,
        })
    }
}
