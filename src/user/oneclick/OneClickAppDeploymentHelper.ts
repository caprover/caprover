import DockerApi from '../../docker/DockerApi'
import DataStore from '../../datastore/DataStore'
import { uploadCaptainDefinitionContent as uploadCaptainDefinitionContentHandler } from '../../handlers/users/apps/appdata/AppDataHandler'
import {
    getAllAppDefinitions,
    registerAppDefinition,
    updateAppDefinition,
} from '../../handlers/users/apps/appdefinition/AppDefinitionHandler'
import { registerProject } from '../../handlers/users/ProjectHandler'
import { IAppDef, IAppEnvVar } from '../../models/AppDefinition'
import { ICaptainDefinition } from '../../models/ICaptainDefinition'
import {
    IDockerComposeService,
    IOneClickSeedFile,
} from '../../models/IOneClickAppModels'
import { ProjectDefinition } from '../../models/ProjectDefinition'
import DockerComposeToServiceOverride, {
    ComposeExecutionSemantics,
} from '../../utils/DockerComposeToServiceOverride'
import composeAppConfig from '../../utils/ComposeAppConfig'
import Utils from '../../utils/Utils'
import ServiceManager from '../ServiceManager'
import CaptainConstants from '../../utils/CaptainConstants'

// Paths and contents are passed as environment variables, so they never need shell escaping.
export function buildSeedFilesContainerCommand(
    containerPath: string,
    seedFiles: IOneClickSeedFile[]
) {
    // A failed write must fail the seeding container instead of being ignored
    const command: string[] = ['set -e']
    const env: IAppEnvVar[] = []
    seedFiles.forEach((file, index) => {
        env.push(
            {
                key: `CAP_SEED_PATH_${index}`,
                value: `${containerPath}/${file.path}`,
            },
            { key: `CAP_SEED_FILE_${index}`, value: file.content }
        )
        command.push(
            `f="$CAP_SEED_PATH_${index}"; mkdir -p "$(dirname "$f")"`,
            // Never overwrite a file that already exists in the volume
            `[ -e "$f" ] || { printf '%s' "$CAP_SEED_FILE_${index}" > "$f";${
                file.mode !== undefined ? ` chmod ${file.mode} "$f";` : ''
            }${file.uid !== undefined ? ` chown ${file.uid}:${file.gid ?? file.uid} "$f";` : ''} }`
        )
    })
    return { command: ['sh', '-c', command.join('\n')], env }
}

class ApiManager {
    constructor(
        private dataStore: DataStore,
        private serviceManager: ServiceManager
    ) {
        // Initialize if needed
    }
    registerNewApp(
        appName: string,
        projectId: string,
        hasPersistentData: boolean,
        isDetachedBuild: boolean
    ): Promise<any> {
        return registerAppDefinition(
            {
                appName,
                projectId,
                hasPersistentData,
                isDetachedBuild,
            },
            this.dataStore,
            this.serviceManager
        )
    }

    registerProject(projectDef: ProjectDefinition) {
        return registerProject(projectDef, this.dataStore)
    }
    getAllApps() {
        return getAllAppDefinitions(this.dataStore, this.serviceManager)
    }
    getAppDefinition(appName: string) {
        return this.getAllApps().then(function (result) {
            const appDef = (result.data.appDefinitions as IAppDef[]).find(
                (element) => element.appName === appName
            )
            if (!appDef) {
                throw new Error(`App ${appName} was not found!!`)
            }
            return appDef
        })
    }
    updateConfigAndSave(appName: string, appDef: IAppDef) {
        return updateAppDefinition({ appName, ...appDef }, this.serviceManager)
    }
    uploadCaptainDefinitionContent(
        appName: string,
        captainDefinition: ICaptainDefinition,
        gitHash: string,
        isDetachedBuild: boolean
    ) {
        const captainDefinitionContent = JSON.stringify(captainDefinition)

        return uploadCaptainDefinitionContentHandler(
            {
                appName,
                isDetachedBuild,
                captainDefinitionContent,
                gitHash,
            },
            this.serviceManager
        )
    }
}

export default class OneClickAppDeploymentHelper {
    private apiManager: ApiManager

    constructor(
        private dataStore: DataStore,
        serviceManager: ServiceManager
    ) {
        this.apiManager = new ApiManager(dataStore, serviceManager)
    }

    /**
     * Writes the seed files of the service into their volumes. Runs only during the very first deployment:
     * it is not part of the app definition, so the files are never recreated or overwritten afterwards.
     */
    createSeedFilesPromise(
        appName: string,
        dockerComposeService: IDockerComposeService
    ) {
        const self = this
        return Promise.resolve().then(function () {
            const seedFiles = composeAppConfig(
                dockerComposeService,
                `services.${appName}`
            ).seedFiles
            if (!seedFiles?.length) {
                return
            }
            if (!dockerComposeService.image) {
                throw new Error(
                    `services.${appName}.image: an image is required to write seedFiles into volumes`
                )
            }
            const imageName = dockerComposeService.image
            return self.apiManager
                .getAppDefinition(appName)
                .then(function (appDef) {
                    return seedFiles.reduce(function (promise, volume) {
                        return promise.then(function () {
                            const { command, env } =
                                buildSeedFilesContainerCommand(
                                    volume.containerPath,
                                    volume.files
                                )
                            return DockerApi.get()
                                .createContainer({
                                    imageName,
                                    command,
                                    volumes: [
                                        {
                                            volumeName: self.dataStore
                                                .getAppsDataStore()
                                                .getVolumeName(
                                                    volume.volumeName,
                                                    !!appDef.isLegacyAppName
                                                ),
                                            containerPath: volume.containerPath,
                                        },
                                    ],
                                    network:
                                        CaptainConstants.captainNetworkName,
                                    arrayOfEnvKeyAndValue: env,
                                    sticky: false,
                                    wait: true,
                                })
                                .then(function (waitResult) {
                                    const statusCode = (
                                        waitResult as
                                            | {
                                                  StatusCode: number
                                              }
                                            | undefined
                                    )?.StatusCode
                                    if (statusCode) {
                                        throw new Error(
                                            `Writing seed files into volume ${volume.volumeName} of ${appName} failed with exit code ${statusCode}`
                                        )
                                    }
                                })
                        })
                    }, Promise.resolve())
                })
        })
    }

    createRegisterPromise(
        appName: string,
        dockerComposeService: IDockerComposeService,
        projectMemoryCache: { projectId: string }
    ) {
        const self = this
        return Promise.resolve().then(function () {
            return self.apiManager.registerNewApp(
                appName,
                projectMemoryCache.projectId,
                !!dockerComposeService.volumes &&
                    !!dockerComposeService.volumes.length,
                false
            )
        })
    }
    createRegisterPromiseProject(
        appName: string,
        projectMemoryCache: { projectId: string }
    ) {
        const self = this
        return Promise.resolve().then(function () {
            const projectDef: ProjectDefinition = {
                id: '',
                name: appName,
                description: ``,
            }
            // change backend to ensure this returns project ID
            return self.apiManager
                .registerProject(projectDef)
                .then(function (result) {
                    projectMemoryCache.projectId = result.data.id
                })
        })
    }

    createConfigurationPromise(
        appName: string,
        dockerComposeService: IDockerComposeService,
        capAppName: string,
        executionSemantics: ComposeExecutionSemantics
    ) {
        const self = this
        return Promise.resolve().then(function () {
            return self.apiManager
                .getAllApps()
                .then(function (result) {
                    const appDefs = result.data.appDefinitions as IAppDef[]
                    for (let index = 0; index < appDefs.length; index++) {
                        const element = appDefs[index]
                        if (element.appName === appName) {
                            return Utils.copyObject(element)
                        }
                    }
                })
                .then(function (appDef) {
                    if (!appDef) {
                        throw new Error(
                            'App was not found right after registering!!'
                        )
                    }

                    appDef.volumes = appDef.volumes || []
                    appDef.tags = [
                        {
                            tagName: capAppName,
                        },
                    ]

                    const config = composeAppConfig(
                        dockerComposeService,
                        `services.${appName}`
                    )
                    appDef.volumes.push(...config.volumes)
                    appDef.ports = [...(appDef.ports || []), ...config.ports]
                    appDef.envVars = [
                        ...(appDef.envVars || []),
                        ...config.envVars,
                    ]

                    const overrideYaml =
                        DockerComposeToServiceOverride.convertUnconsumedComposeParametersToServiceOverride(
                            dockerComposeService,
                            executionSemantics,
                            `services.${appName}`
                        )

                    if (overrideYaml) {
                        appDef.serviceUpdateOverride = overrideYaml
                    }

                    if (dockerComposeService.caproverExtra) {
                        if (
                            dockerComposeService.caproverExtra.containerHttpPort
                        ) {
                            appDef.containerHttpPort =
                                dockerComposeService.caproverExtra.containerHttpPort
                        }

                        if (
                            dockerComposeService.caproverExtra.notExposeAsWebApp
                        ) {
                            appDef.notExposeAsWebApp = true
                        }
                        if (
                            dockerComposeService.caproverExtra.websocketSupport
                        ) {
                            appDef.websocketSupport = true
                        }
                    }

                    return self.apiManager.updateConfigAndSave(appName, appDef)
                })
        })
    }

    createDeploymentPromise(
        appName: string,
        dockerComposeService: IDockerComposeService
    ) {
        const self = this
        return Promise.resolve().then(function () {
            const captainDefinition: ICaptainDefinition = {
                schemaVersion: 2,
            }

            if (dockerComposeService.image) {
                captainDefinition.imageName = dockerComposeService.image
            } else {
                captainDefinition.dockerfileLines =
                    dockerComposeService.caproverExtra?.dockerfileLines
            }

            return self.apiManager.uploadCaptainDefinitionContent(
                appName,
                captainDefinition,
                '',
                false
            )
        })
    }
}
