import { IHashMapGeneric } from './ICacheGeneric'

export interface IOneClickAppIdentifier {
    sortScore?: number // 0-1 and dynamically calculated based on search terms
    isOfficial?: boolean
    name: string
    displayName: string
    description: string
    logoUrl: string
    baseUrl: string
}

export interface IOneClickVariable {
    id: string
    label: string
    defaultValue?: string
    validRegex?: string
    description?: string
}

export interface IOneClickSeedFile {
    // Relative to the root of the volume it belongs to
    path: string
    content: string
    mode?: string | number
    uid?: string | number
    gid?: string | number
}

export interface IOneClickVolumeSeedFiles {
    volumeName: string
    containerPath: string
    files: IOneClickSeedFile[]
}

export interface IDockerComposeService {
    image?: string
    volumes?: (
        | string
        | {
              type: 'volume' | 'bind'
              source: string
              target: string
              read_only?: boolean
              // CapRover property, not DockerCompose: written into the named volume once on installation
              seedFiles?: IOneClickSeedFile[]
          }
    )[]
    ports?: (
        | string
        | {
              target: number | string
              published: number | string
              protocol?: 'tcp' | 'udp'
              mode?: 'ingress' | 'host'
          }
    )[]
    environment?: IHashMapGeneric<string | number | boolean | null> | string[]
    depends_on?: string[] | Record<string, unknown>
    hostname?: string
    cap_add?: string[]
    command?: string | string[] | null
    entrypoint?: string | string[] | null

    // These are CapRover property, not DockerCompose. We use this instead of image if we need to extend the image.
    caproverExtra?: {
        dockerfileLines?: string[]
        containerHttpPort: number
        notExposeAsWebApp: boolean // This is actually a string "true", make sure to double negate!
        websocketSupport: boolean // This is actually a string "true", make sure to double negate!
    }
}

export interface IOneClickTemplate {
    services: IHashMapGeneric<IDockerComposeService>
    captainVersion: number
    caproverOneClickApp: {
        instructions: {
            start: string
            end: string
        }
        displayName: string
        variables: IOneClickVariable[]
    }
}
