import type { IDockerComposeService } from '../models/IOneClickAppModels'
import type { ComposeExecutionSemantics } from './DockerComposeToServiceOverride'

type FieldSupport = 'both' | 'standard' | 'ignored'
type CapRoverExtra = NonNullable<IDockerComposeService['caproverExtra']>

// When changing either map, update the frontend's consumedServiceFields and
// consumedExtraFields to match standard Compose support. TypeScript checks only
// the backend model, so verify the frontend's ignored-field warnings separately.
// https://github.com/caprover/caprover-frontend/blob/master/src/utils/dockerComposeFields.ts
//
// Classify keys by what deployment consumes, independent of value syntax.
// Image, persistent app registration and caproverExtra
// https://github.com/caprover/caprover/blob/master/src/user/oneclick/OneClickAppDeploymentHelper.ts
// Environment, volumes and ports
// https://github.com/caprover/caprover/blob/master/src/utils/ComposeAppConfig.ts
// depends_on (deployment order only)
// https://github.com/caprover/caprover/blob/master/src/user/oneclick/OneClickAppDeployManager.ts
// Hostname, cap_add, command and entrypoint
// https://github.com/caprover/caprover/blob/master/src/utils/DockerComposeToServiceOverride.ts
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
