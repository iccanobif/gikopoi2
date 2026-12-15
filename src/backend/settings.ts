import { readFileSync } from "fs"
import log from "loglevel"

export interface MediaGatewaySettings
{
    id: string
    publicUrl: string // reached by browsers, e.g. https://media1.example.com
    adminUrl: string // reached by the backend, e.g. http://10.0.0.5:8080
}

interface PoiPoiSettings
{
    persistorUrl: string,
    persistorSecret: string,
    enableSSL: boolean,
    mediaGateways: MediaGatewaySettings[]
    mediaGatewaySecret: string // signs the publish and watch tokens
    mediaGatewayAdminSecret: string // authenticates the admin API and the webhook
    isBehindProxy: boolean
    restrictLoginByIp: boolean
    abuseIpDBApiKey: string
    adminKey: string
    censoredWordsRegex: string
    noStreamIPs: string[],
    blockedVpnDomainRegex: string,
}

let jsonContents: PoiPoiSettings;

try
{
    const fileStringContents = readFileSync("local-settings.json", { encoding: "utf8" })
    jsonContents = JSON.parse(fileStringContents)
}
catch(err) {
    log.warn("Error reading local-settings.json file: " + err)

    jsonContents = JSON.parse(process.env.GIKO2_SETTINGS || "{}" as string)
}

export const settings: PoiPoiSettings = {
    enableSSL: jsonContents.enableSSL || false,
    persistorUrl: jsonContents.persistorUrl,
    persistorSecret: jsonContents.persistorSecret,

    mediaGateways: jsonContents.mediaGateways || [],
    mediaGatewaySecret: jsonContents.mediaGatewaySecret,
    mediaGatewayAdminSecret: jsonContents.mediaGatewayAdminSecret,
    isBehindProxy: jsonContents.isBehindProxy == undefined ? true : jsonContents.isBehindProxy,
    restrictLoginByIp: jsonContents.restrictLoginByIp == undefined ? true : jsonContents.restrictLoginByIp,
    abuseIpDBApiKey: jsonContents.abuseIpDBApiKey,
    adminKey: jsonContents.adminKey,
    // $-^ is a regex that never matches any string
    censoredWordsRegex: jsonContents.censoredWordsRegex || "$-^",
    noStreamIPs: jsonContents.noStreamIPs || [],
    blockedVpnDomainRegex: jsonContents.blockedVpnDomainRegex || "$-^",
}
