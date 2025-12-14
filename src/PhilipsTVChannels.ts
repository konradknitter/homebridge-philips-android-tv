
interface Channel {
    ccid: string;
    name: string;
    object: Record<string, string>;
}

class PhilipsTVChannels {
    private channelMap = new Map<string, Channel>();
    private nameMap = new Map<string, Channel>();
    
    reloadChannels(channels: any) {
        this.channelMap.clear();
        this.nameMap.clear();

        if (channels && channels.Channel) {
            for (const channel of channels.Channel) {
                const channelObj = {
                    ccid: channel.ccid, name: channel.name, object: channel,
                };
                this.channelMap.set(channel.ccid, channelObj);
                this.nameMap.set(channel.name, channelObj);
            }
        }
    }

    getObjectByName(name: string) : Record<string, string> {
        return this.nameMap.get(name)?.object || {};
    }

    getNameByCcid(ccid: string) : string {
        return this.channelMap.get(ccid)?.name || '';
    }
    
    getObjectByCcid(ccid: string) : Record<string, string> {
        return this.channelMap.get(ccid)?.object || {};
    }
}

export = PhilipsTVChannels;