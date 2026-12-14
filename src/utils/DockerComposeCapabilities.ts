import type { IDockerComposeService } from '../models/IOneClickAppModels'
import type { ComposeExecutionSemantics } from './DockerComposeToServiceOverride'

type FieldSupport = 'both' | 'standard' | 'ignored'
type CapRoverExtra = NonNullable<IDockerComposeService['caproverExtra']>

// Classify every modeled key by what deployment consumes, independent of value syntax.
const serviceFields = {
    image: 'both',
    volumes: 'both',
    ports: 'both',
    environment: 'both',
    depends_on: 'both',
    hostname: 'both',
    cap_add: 'both',
    command: 'both',
    entrypoint: 'standard',
    caproverExtra: 'both',
} satisfies Record<keyof IDockerComposeService, FieldSupport>

const caproverExtraFields = {
    dockerfileLines: 'both',
    containerHttpPort: 'both',
    notExposeAsWebApp: 'both',
    websocketSupport: 'both',
} satisfies Record<keyof CapRoverExtra, FieldSupport>

export function getDockerComposeCapabilities(
    semantics: ComposeExecutionSemantics
) {
    function consumedFields(fields: Record<string, FieldSupport>) {
        return Object.entries(fields)
            .filter(
                ([, support]) => support === 'both' || support === semantics
            )
            .map(([key]) => key)
    }

    return {
        serviceFields: consumedFields(serviceFields),
        caproverExtraFields: consumedFields(caproverExtraFields),
    }
}
