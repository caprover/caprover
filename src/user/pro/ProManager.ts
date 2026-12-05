import axios from 'axios'
import ApiStatusCodes from '../../api/ApiStatusCodes'
import ProDataStore from '../../datastore/ProDataStore'
import {
    IProConfig,
    IProFeatures,
    ProAlertActionType,
    ProAlertEvent,
} from '../../models/IProFeatures'
import CaptainConstants from '../../utils/CaptainConstants'
import EnvVars from '../../utils/EnvVars'
import Logger from '../../utils/Logger'
import FeatureFlags from '../FeatureFlags'
import { CapRoverEventType, ICapRoverEvent } from './../events/ICapRoverEvent'

type API_METHOD = 'post' | 'get'

const API_KEY_HEADER = 'x-api-key'
const LOW_DISK_EVENT_TIMEOUT = 10000 // ms
// Analytics accepts UUIDv4 only. Group missing IDs without persisting a new ID.
const UNKNOWN_SHADOW_ID = '00000000-0000-4000-8000-000000000000'

export default class ProManager {
    private static activeApiIndex = Math.floor(Math.random() * 2)

    constructor(
        private proDataStore: ProDataStore,
        private featureFlagsProvider: FeatureFlags
    ) {
        //
    }

    private static incrementApiDomain() {
        this.activeApiIndex++
    }

    private static getBaseUrl() {
        return (
            CaptainConstants.configs.proApiDomains[
                ProManager.activeApiIndex %
                    CaptainConstants.configs.proApiDomains.length
            ] + '/api/v1'
        )
    }

    private callApi(
        method: API_METHOD,
        path: string,
        data: any,
        apiKeyOverride?: string,
        timeout?: number
    ) {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.getHeaders(apiKeyOverride)
            })
            .then(function (headers) {
                return axios({
                    method: method,
                    data: data,
                    url: ProManager.getBaseUrl() + path,
                    headers: headers,
                    timeout,
                })
            })
            .then(function (axiosResponse) {
                return axiosResponse.data // actual HTTP response data
            })
            .then(function (data) {
                if (data.status === 1100) {
                    return self.proDataStore
                        .clearAllProConfigs() //
                        .then(function () {
                            throw ApiStatusCodes.createError(
                                ApiStatusCodes.STATUS_ERROR_PRO_API_KEY_INVALIDATED,
                                'Invalid API Key, removing API Key from the config'
                            )
                        })
                }

                if (data.status && data.status !== 100) {
                    throw ApiStatusCodes.createError(
                        ApiStatusCodes.STATUS_ERROR_GENERIC,
                        data.description
                    )
                }

                if (!data.data) throw new Error('Unexpected Pro API response')
                return data.data // pulling out data part of CapRover Pro API response
            })
            .catch((err) => {
                Logger.e(err)

                if (err.captainErrorType) {
                    throw err
                }

                // only switch to the backup instance if the main instance is throwing unknown error
                ProManager.incrementApiDomain()

                throw ApiStatusCodes.createError(
                    ApiStatusCodes.STATUS_ERROR_GENERIC,
                    `Pro API failed`
                )
            })
    }

    private buildHeaders(installationId: string, apiKey: string) {
        return {
            'x-caprover-version': CaptainConstants.configs.version,
            'x-installation-id': installationId,
            [API_KEY_HEADER]: apiKey,
        }
    }

    private async getHeaders(apiKeyOverride?: string) {
        const apiKey = apiKeyOverride || (await this.proDataStore.getApiKey())
        const installationId = await this.proDataStore.getInstallationId()
        return this.buildHeaders(installationId, apiKey)
    }

    getState(): Promise<IProFeatures> {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.proDataStore.getApiKey()
            })
            .then(function (apiKey) {
                const flags = self.featureFlagsProvider.getFeatureFlags()
                return {
                    isSubscribed: !!apiKey,
                    isFeatureFlagEnabled:
                        !!EnvVars.CAPTAIN_IS_DEBUG || //
                        !!apiKey || // if API key is there, assume feature flag is enabled
                        !!EnvVars.FORCE_ENABLE_PRO || //
                        (flags && flags[FeatureFlags.IS_PRO_ENABLED]),
                }
            })
    }

    verifyToken(tokenSuppliedByClient: string) {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.callApi('post', `/caprover/otp/validate`, {
                    token: tokenSuppliedByClient,
                })
            })
            .then(function (data) {
                return !!data.isValid
            })
    }

    validateApiKey(apiKey: string, instanceUrl: string) {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.callApi(
                    'post',
                    `/caprover/claim`,
                    {
                        instanceUrl,
                    },
                    apiKey
                )
            })
            .then(function (data) {
                return !!data.isApiKeyOk
            })
    }

    regenerateSecret() {
        const self = this
        return Promise.resolve()
            .then(function () {
                return self.callApi('post', `/caprover/otp/secret`, {})
            })
            .then(function (data) {
                return data ? `${data.otpPath || ''}` : ''
            })
    }

    getConfig(): Promise<IProConfig> {
        const self = this
        return Promise.resolve().then(function () {
            return self.proDataStore.getConfig()
        })
    }
    updateConfig(proConfigs: IProConfig): Promise<void> {
        const self = this
        return Promise.resolve() //
            .then(function () {
                return self.getConfig()
            })
            .then(function (oldConfig) {
                return self.proDataStore
                    .updateConfig(proConfigs)
                    .then(function () {
                        return self.callApi('post', `/caprover/configs`, {
                            proConfigs: proConfigs,
                        })
                    })
                    .catch((err) => {
                        Logger.e(err)
                        if (
                            err.captainErrorType ===
                            ApiStatusCodes.STATUS_ERROR_PRO_API_KEY_INVALIDATED
                        ) {
                            return // do not revert the config if the API key is invalidated
                        }
                        return self.proDataStore
                            .updateConfig(oldConfig)
                            .then(function () {
                                throw err
                            })
                    })
            })
            .then(function () {
                //
            })
    }

    reportEvent(event: ICapRoverEvent) {
        const self = this
        return Promise.resolve()
            .then(async function () {
                if (event.eventType !== CapRoverEventType.LowDiskSpace) {
                    return self.callApi('post', `/caprover/event`, { event })
                }

                const config = await self.getConfig()
                const emailEnabled = config.alerts.some(
                    (alert) =>
                        alert.event === ProAlertEvent.LowDiskSpace &&
                        alert.action.actionType === ProAlertActionType.email
                )
                if (!emailEnabled) return

                const apiKey = await self.proDataStore.getApiKey()
                if (!apiKey) return

                return self.callApi(
                    'post',
                    `/caprover/event`,
                    { event },
                    apiKey,
                    LOW_DISK_EVENT_TIMEOUT
                )
            })
            .catch((err) => {
                Logger.e(err)
            })
    }

    isEventEnabledForProReporting(event: ICapRoverEvent): boolean {
        switch (event.eventType) {
            case CapRoverEventType.AppBuildFailed:
            case CapRoverEventType.UserLoggedIn:
            case CapRoverEventType.AppBuildSuccessful:
            case CapRoverEventType.LowDiskSpace:
                return true

            case CapRoverEventType.ConfigStoreShadowReport:
            case CapRoverEventType.InstanceStarted:
            case CapRoverEventType.OneClickAppDetailsFetched:
            case CapRoverEventType.OneClickAppListFetched:
            case CapRoverEventType.OneClickAppDeployStarted:
                return false
        }
    }

    reportUnAuthAnalyticsEvent(event: ICapRoverEvent) {
        const shadowReport =
            event.eventType === CapRoverEventType.ConfigStoreShadowReport
        return Promise.resolve()
            .then(async () => {
                const installationId = shadowReport
                    ? (await this.proDataStore.getExistingInstallationId()) ||
                      UNKNOWN_SHADOW_ID
                    : await this.proDataStore.getInstallationId()
                const { data } = await axios({
                    method: 'post',
                    data: { event },
                    url: `${CaptainConstants.configs.analyticsDomain}/api/v1/analytics/event`,
                    headers: this.buildHeaders(installationId, ''),
                    timeout: shadowReport ? 5000 : undefined,
                })
                if (data.status && data.status !== 100) {
                    throw ApiStatusCodes.createError(
                        ApiStatusCodes.STATUS_ERROR_GENERIC,
                        data.description
                    )
                }

                if (!data.data) throw new Error('Unexpected Pro API response')
                return data.data // pulling out data part of CapRover Pro API response
            })
            .catch(() => {
                Logger.w('Anonymous analytics event delivery failed.')
            })
    }
}
