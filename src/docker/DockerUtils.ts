import CaptainConstants from '../utils/CaptainConstants'
import { runClusterSsh } from '../utils/ClusterSsh'
import DockerApi from './DockerApi'

export default class DockerUtils {
    static joinDockerNode(
        dockerApi: DockerApi,
        sshUser: string,
        sshPort: number,
        captainIpAddress: string,
        isManager: boolean,
        remoteNodeIpAddress: string,
        privateKey: string
    ) {
        const remoteUserName = sshUser // Docker requires root access. It has to be root or any non root user that can run Docker without sudo

        return Promise.resolve()
            .then(function () {
                return dockerApi.getJoinToken(isManager)
            })
            .then(function (token) {
                return runClusterSsh(
                    remoteNodeIpAddress,
                    sshPort,
                    remoteUserName,
                    privateKey,
                    CaptainConstants.disableFirewallCommand +
                        ' ' +
                        dockerApi.createJoinCommand(
                            captainIpAddress,
                            token,
                            remoteNodeIpAddress
                        )
                ).then(() => undefined)
            })
    }
}
