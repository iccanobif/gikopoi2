import { readFileSync } from "fs"
import log from "loglevel"

export interface MediaGatewaySettings
{
    id: string
    url: string // base URL of the gateway, reached by both browsers and the backend, e.g. https://media1.example.com
    // Where the backend itself reaches the gateway, if different from url. It's not read
    // from local-settings.json but from the MEDIA_GATEWAY_INTERNAL_URLS environment variable:
    // see parseInternalUrls().
    internalUrl?: string
}

// MEDIA_GATEWAY_INTERNAL_URLS maps gateway ids to the URL the backend uses for them, e.g.
// "local=http://media-gateway-1:8080,local2=http://media-gateway-2:8080". It's for docker
// compose, where the backend runs in a container and the "localhost" in the url that the
// browser uses would point at the backend container itself. Gateways without an entry use url.
function parseInternalUrls(value: string | undefined): { [gatewayId: string]: string }
{
    const result: { [gatewayId: string]: string } = {}
    for (const item of (value || "").split(","))
    {
        const trimmed = item.trim()
        if (!trimmed) continue
        const separatorIndex = trimmed.indexOf("=")
        const gatewayId = trimmed.slice(0, separatorIndex).trim()
        const url = trimmed.slice(separatorIndex + 1).trim()
        if (separatorIndex <= 0 || !url)
        {
            log.warn("Ignoring invalid MEDIA_GATEWAY_INTERNAL_URLS entry: " + trimmed)
            continue
        }
        result[gatewayId] = url
    }
    return result
}

function withInternalUrls(gateways: MediaGatewaySettings[]): MediaGatewaySettings[]
{
    const internalUrls = parseInternalUrls(process.env.MEDIA_GATEWAY_INTERNAL_URLS)
    return gateways.map(gateway => internalUrls[gateway.id]
        ? { ...gateway, internalUrl: internalUrls[gateway.id] }
        : gateway)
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

    mediaGateways: withInternalUrls(jsonContents.mediaGateways || []),
    mediaGatewaySecret: jsonContents.mediaGatewaySecret,
    mediaGatewayAdminSecret: jsonContents.mediaGatewayAdminSecret,
    isBehindProxy: jsonContents.isBehindProxy == undefined ? true : jsonContents.isBehindProxy,
    restrictLoginByIp: jsonContents.restrictLoginByIp == undefined ? true : jsonContents.restrictLoginByIp,
    abuseIpDBApiKey: jsonContents.abuseIpDBApiKey,
    adminKey: jsonContents.adminKey,
    // $-^ is a regex that never matches any string
    censoredWordsRegex: jsonContents.censoredWordsRegex || "$-^",
    blockedVpnDomainRegex: jsonContents.blockedVpnDomainRegex || "$-^",
}
