import Gio from 'gi://Gio';

export const BUS_NAME = 'dev.gnometracker.TimeTracker';
export const OBJECT_PATH = '/dev/gnometracker/TimeTracker';
export const IFACE = 'dev.gnometracker.TimeTracker';

/**
 * Small promise wrapper around the session D-Bus service.
 * Every remote method returns one JSON string.
 */
export class ServiceClient {
    constructor() {
        this._destroyed = false;
        this._subscriptionId = 0;
    }

    get destroyed() {
        return this._destroyed;
    }

    call(method, variant = null, timeoutMs = 20000) {
        return new Promise((resolve, reject) => {
            if (this._destroyed) {
                reject(new Error('Service client is closed'));
                return;
            }

            let session;
            try {
                session = Gio.DBus.session;
            } catch (error) {
                reject(error);
                return;
            }

            if (!session) {
                reject(new Error('No session bus'));
                return;
            }

            try {
                session.call(
                    BUS_NAME,
                    OBJECT_PATH,
                    IFACE,
                    method,
                    variant,
                    null,
                    Gio.DBusCallFlags.NONE,
                    timeoutMs,
                    null,
                    (connection, result) => {
                        if (this._destroyed) {
                            reject(new Error('Service client is closed'));
                            return;
                        }

                        try {
                            const reply = connection.call_finish(result);
                            const body = reply.deepUnpack();
                            if (!body || typeof body[0] !== 'string')
                                throw new Error('Invalid service reply');
                            resolve(JSON.parse(body[0]));
                        } catch (error) {
                            reject(error);
                        }
                    }
                );
            } catch (error) {
                reject(error);
            }
        });
    }

    subscribe(callback) {
        this.unsubscribe();

        try {
            this._subscriptionId = Gio.DBus.session.signal_subscribe(
                BUS_NAME,
                IFACE,
                'StateChanged',
                OBJECT_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                () => {
                    if (!this._destroyed)
                        callback();
                }
            );
        } catch (error) {
            console.error(`Time Tracker: could not subscribe to service: ${error.message}`);
            this._subscriptionId = 0;
        }
    }

    unsubscribe() {
        if (!this._subscriptionId)
            return;
        try {
            Gio.DBus.session.signal_unsubscribe(this._subscriptionId);
        } catch (error) {
            // The bus may already be gone during session shutdown.
        }
        this._subscriptionId = 0;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this.unsubscribe();
    }
}
