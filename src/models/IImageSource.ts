import { RepoInfo } from './AppDefinition'

export interface IImageSource {
    // Server-authorized for this build only. Never read from captain-definition.
    useBuildRegistryCredentials?: boolean
    uploadedTarPathSource?: { uploadedTarPath: string; gitHash: string }
    captainDefinitionContentSource?: {
        captainDefinitionContent: string
        gitHash: string
    }
    repoInfoSource?: RepoInfo
}
