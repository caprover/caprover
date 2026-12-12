import { takeShadowReport } from '../../../datastore/ShadowConfigStore'
import EnvVars from '../../../utils/EnvVars'
import ProManager from '../../pro/ProManager'
import { CapRoverEventType, ICapRoverEvent } from '../ICapRoverEvent'
import { IEventsEmitter } from '../IEventsEmitter'

export class AnalyticsLogger extends IEventsEmitter {
    constructor(private proManager: ProManager) {
        super()
        if (
            !EnvVars.CAPROVER_DISABLE_ANALYTICS &&
            !EnvVars.CAPROVER_DISABLE_DATASTORE_SHADOW
        ) {
            // A timer is the only reporting trigger. Header lookups may themselves read the datastore.
            setInterval(
                () => {
                    void Promise.resolve()
                        .then(() =>
                            proManager.reportUnAuthAnalyticsEvent({
                                eventType:
                                    CapRoverEventType.ConfigStoreShadowReport,
                                eventMetadata: takeShadowReport(),
                            })
                        )
                        .catch(() => {})
                },
                24 * 60 * 60 * 1000
            ).unref()
        }
    }
    isEventApplicable(event: ICapRoverEvent): boolean {
        if (EnvVars.CAPROVER_DISABLE_ANALYTICS) {
            return false
        }

        // some events aren't appropriate for usage stats
        switch (event.eventType) {
            case CapRoverEventType.LowDiskSpace:
            case CapRoverEventType.AppBuildFailed:
            case CapRoverEventType.AppBuildSuccessful:
            case CapRoverEventType.UserLoggedIn: // perhaps anonymize the IP address and send it in the future
                return false

            case CapRoverEventType.ConfigStoreShadowReport:
            case CapRoverEventType.InstanceStarted:
            case CapRoverEventType.OneClickAppDetailsFetched:
            case CapRoverEventType.OneClickAppListFetched:
            case CapRoverEventType.OneClickAppDeployStarted:
                return true
        }
    }

    emitEvent(event: ICapRoverEvent): void {
        this.proManager.reportUnAuthAnalyticsEvent(event)
    }
}
