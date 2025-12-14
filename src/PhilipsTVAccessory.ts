import {
    API,
    CharacteristicEventTypes,
    CharacteristicGetCallback,
    CharacteristicSetCallback,
    CharacteristicValue,
    Logger,
    PlatformAccessory,
    Service,
} from 'homebridge';

import { Authentication, PhilipsTV, PhilipsTVConfig } from '@konradknitter/philipsandroidtv';
import PhilipsTVChannels from './PhilipsTVChannels';

interface ConfiguredApp {
    name: string;
    type: 'app' | 'channel';
}

interface PhilipsApp {
    label: string;
    intent: {
        component: {
            packageName: string;
            className: string;
        };
        action: string;
    };
    order: number;
    id: string;
    type: string;
}

interface PhilipsAppsResponse {
    version: number;
    applications: PhilipsApp[];
}

export interface PhilipsTVPluginConfig {
    debug: boolean;
    name: string;
    ip: string;
    macAddress: string;
    apiVersion: number;
    wakeUntilAPIReadyCounter: number;
    apiUser: string;
    apiPass: string;
    alternatingPlayPause: boolean;
    broadcastIP: string;
    channels: {
        useFavorites: boolean;
        favoriteListId: number;
        includeAll: boolean;
        channels: Array<string>;
    };
    apps: Array<string>;
    wakeOnLanRequests: number;
    wakeOnLanTimeout: number;
}

export class PhilipsTVAccessory {
    private readonly accessory: PlatformAccessory;
    private readonly api: API;
    private readonly config: PhilipsTVPluginConfig;
    private readonly channels: PhilipsTVChannels;
    private readonly log: Logger;
    private apps: PhilipsAppsResponse = { version: 0, applications: [] };
    private rawChannels: any = { Channel: [] };
    private configuredApps: Record<number, ConfiguredApp> = {};
    private appPackageToId: Map<string, number> = new Map();
    private channelNameToId: Map<string, number> = new Map();
    private tvService?: Service;
    private tvSpeaker?: Service;
    private informationService?: Service;
    private tv: PhilipsTV;

    private lastPlayPause = 'Play';

    private on = false;
    private responsive = false;
    private volume = 0;
    private lastPositiveVolume = 0;
    private currentApp = {
        component: {
            packageName: '',
        },
    };

    private currentChannel = {
        channel: {
            name: '',
        },
    };

    private volumeDebounceTimer: NodeJS.Timeout | null = null;
    private keyMap: Map<CharacteristicValue, string> = new Map();

    constructor(log: Logger, api: API, accessory: PlatformAccessory, config: PhilipsTVPluginConfig) {
        this.accessory = accessory;
        this.api = api;
        this.config = config;
        this.log = log;
        this.channels = new PhilipsTVChannels;

        if (this.config.alternatingPlayPause) {
            this.log.info('[' + this.config.name + '] Alternating Play/Pause enabled.');
        }

        this.initializeKeyMap();

        const auth: Authentication = {
            user: config.apiUser,
            pass: config.apiPass,
            sendImmediately: false,
        };

        const tvConfig: PhilipsTVConfig = {
            apiVersion: 6,
            wakeUntilAPIReadyCounter: 100,
            broadcastIP: '255.255.255.255',
            wakeOnLanRequests: 1,
            wakeOnLanTimeout: 1000,
        };

        if (this.config.apiVersion) {
            tvConfig.apiVersion = this.config.apiVersion;
        }

        if (this.config.wakeUntilAPIReadyCounter) {
            tvConfig.wakeUntilAPIReadyCounter = this.config.wakeUntilAPIReadyCounter;
        }

        if (this.config.broadcastIP) {
            tvConfig.broadcastIP = this.config.broadcastIP;
        }
        
        this.tv = new PhilipsTV(config.ip, config.macAddress, auth, tvConfig);
    }

    getSupportingServices() {
        return [this.tvService, this.tvSpeaker];
    }

    async fetchTVData() {
        this.log.info('[' + this.config.name + '] Connecting to TV to fetch current informations');
        try {
            const result = await this.tv.wakeUntilAPIReady();
            this.log.info('[' + this.config.name + '] TV state ' + JSON.stringify(result));
    
            const apps = await this.tv.getApplications();
            this.log.debug('[' + this.config.name + '] Applications: (lenght) ' + apps.applications.length);
    
            this.apps = apps as unknown as PhilipsAppsResponse;
    
            const channels = await this.tv.getTVChannels();
            this.log.debug('[' + this.config.name + '] Channels: (lenght) ' + channels.Channel.length);
            this.rawChannels = channels;
    
            this.channels.reloadChannels(channels);
    
            await this.tv.getVolumePercentage();
        } catch {
            this.log.error('[' + this.config.name + '] Couldn\'t fetch basic informations from TV.');
        }
    }

    private setupTVService() {
        this.tvService = new this.api.hap.Service.Television(this.accessory.displayName, this.accessory.displayName);
        this.tvService.setCharacteristic(this.api.hap.Characteristic.ConfiguredName, this.accessory.displayName);

        this.tvService.getCharacteristic(this.api.hap.Characteristic.ActiveIdentifier)
            .on(CharacteristicEventTypes.GET, this.getCurrentActivity.bind(this))
            .on(CharacteristicEventTypes.SET, this.launchActivity.bind(this));

        this.tvService.getCharacteristic(this.api.hap.Characteristic.Active)
            .on(CharacteristicEventTypes.GET, this.getOn.bind(this))
            .on(CharacteristicEventTypes.SET, this.setOn.bind(this));

        this.tvService.setCharacteristic(
            this.api.hap.Characteristic.SleepDiscoveryMode,
            this.api.hap.Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE,
        );

        this.tvService.getCharacteristic(this.api.hap.Characteristic.RemoteKey)
            .on('set', this.sendKey.bind(this));
    }

    private setupSpeakerService() {
        this.tvSpeaker = new this.api.hap.Service.TelevisionSpeaker(this.accessory.displayName, 'speaker');

        this.tvSpeaker.setCharacteristic(this.api.hap.Characteristic.Active, this.api.hap.Characteristic.Active.ACTIVE);

        this.tvSpeaker.getCharacteristic(this.api.hap.Characteristic.Mute)
            .on('get', this.getMute.bind(this))
            .on('set', this.setMute.bind(this));

        this.tvSpeaker.getCharacteristic(this.api.hap.Characteristic.Volume)
            .on('get', this.getVolume.bind(this))
            .on('set', this.setVolume.bind(this));

        this.tvSpeaker.setCharacteristic(this.api.hap.Characteristic.VolumeControlType,
            this.api.hap.Characteristic.VolumeControlType.ABSOLUTE);
      
        this.tvSpeaker.getCharacteristic(this.api.hap.Characteristic.VolumeSelector)
            .on('set', this.sendVolumeControl.bind(this));
    }

    private setupInformationService() {
        this.informationService = new this.api.hap.Service.AccessoryInformation()
            .setCharacteristic(this.api.hap.Characteristic.Name, this.accessory.displayName)
            .setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'Philips');
    }

    async setupPlatformAccessory() {
        this.accessory.context.isexternal = true;

        this.setupTVService();
        this.setupSpeakerService();
        this.setupInformationService();

        this.tvService!.addLinkedService(this.tvSpeaker!);
        this.tvService!.addLinkedService(this.informationService!);

        this.accessory.addService(this.tvService!);
        this.accessory.addService(this.tvSpeaker!);

        if (this.config.apps && this.config.apps.length > 0 && this.apps && this.apps.applications.length > 0) {
            for (const application of this.apps.applications) {
                if (this.config.apps.includes(application.label)) {
                    this.setupApplication(application);
                }
            }
        }

        this.log.info('[' + this.config.name + '] Applications setup finished');

        const channels = this.rawChannels;
        let favoriteChannels: any = null;
        if (this.config.channels.useFavorites) {
            try {
                favoriteChannels = await this.tv.getFavoriteList(this.config.channels.favoriteListId);
            } catch (e) {
                this.log.error('[' + this.config.name + '] Failed to fetch favorite channels:', e);
            }
        }

        for (const channel of channels.Channel) {
            if (this.config.channels.includeAll 
                || (this.config.channels.channels && this.config.channels.channels.includes(channel.name))) {
                this.setupChannel(channel);
            } else if (this.config.channels.useFavorites && favoriteChannels) {
                for (const favoriteChannel of favoriteChannels.channels) {
                    if (channel.ccid === favoriteChannel.ccid) {
                        this.setupChannel(channel);
                    }
                }   
            }
        }

        this.log.info('[' + this.config.name + '] Channels setup finished');

        this.checkStatus();
    }

    async checkStatus() {
        try {
            const powerState = await this.tv.getPowerState();

            if (!this.responsive) {
                this.log.info('[' + this.config.name + '] Start responding again.');
                this.responsive = true;
            }

            const isOn = powerState.powerstate === 'On';
            if (isOn !== this.on) {
                this.on = isOn;
                this.log.info('[' + this.config.name + '] TV has been turned ' + (this.on ? 'on' : 'off') + '.');
                this.tvService!.updateCharacteristic(this.api.hap.Characteristic.Active, this.on);
            }

            if (this.on) {
                await this.updateTVState();
            }
        } catch (err) {
            if (this.responsive) {
                this.log.info('[' + this.config.name + '] Stop responding.');
                this.responsive = false;
            }
            if (this.config.debug) {
                this.log.debug('checkStatus: error:' + err);
            }
        } finally {
            const interval = this.on ? 3000 : 15000;
            setTimeout(() => this.checkStatus(), interval);
        }
    }

    private async updateTVState() {
        const [volume, app, tvChannel] = await Promise.all([
            this.tv.getVolumePercentage().catch(e => {
                this.log.debug('Failed to fetch volume:', e);
                return this.volume; // Return current known volume on error
            }),
            this.tv.getCurrentActivity().catch(e => {
                this.log.debug('Failed to fetch current activity:', e);
                return this.currentApp; // Return current known app on error
            }),
            this.tv.getCurrentTVChannel().catch(e => {
                this.log.debug('Failed to fetch current channel:', e);
                return this.currentChannel; // Return current known channel on error
            }),
        ]);

        this.updateVolume(volume);
        this.updateApp(app);
        this.updateChannel(tvChannel);

        const activeId = this.getActiveIdentifierFromState(this.currentApp, this.currentChannel);
        this.tvService!.updateCharacteristic(this.api.hap.Characteristic.ActiveIdentifier, activeId);
    }

    private updateVolume(volume: number) {
        if (volume !== this.volume) {
            this.log.info('[' + this.config.name + '] TV volume has been changed to ' + volume + '%.');
            this.volume = volume;
            if (volume > 0) {
                this.lastPositiveVolume = this.volume;
            }
            this.tvSpeaker!.updateCharacteristic(this.api.hap.Characteristic.Volume, this.volume);
            this.tvSpeaker!.updateCharacteristic(this.api.hap.Characteristic.Mute, this.volume === 0);
        }
    }

    private updateApp(app: any) {
        if (app.component.packageName !== this.currentApp.component.packageName) {
            this.currentApp = app;
            this.log.info('[' + this.config.name + '] Current application has been changed to ' + app.component.packageName + '.');
        }
    }

    private updateChannel(tvChannel: any) {
        if (tvChannel.channel && tvChannel.channel.name !== this.currentChannel.channel.name) {
            this.currentChannel = tvChannel;
            this.log.info('[' + this.config.name + '] TV Channel has been changed to ' + tvChannel.channel.name + '.');
        }
    }

    setupChannel(channel: Record<string, string>) {
        const i = Object.keys(this.configuredApps).length;

        this.configuredApps[i] = {'name': channel.name, 'type': 'channel'};
        this.channelNameToId.set(channel.name, i);
        const service = new this.api.hap.Service.InputSource(this.accessory.displayName + channel.name, channel.name);
                            
        service.setCharacteristic(this.api.hap.Characteristic.Identifier, i);
        service.setCharacteristic(this.api.hap.Characteristic.ConfiguredName, channel.name);
        service.setCharacteristic(
            this.api.hap.Characteristic.IsConfigured, this.api.hap.Characteristic.IsConfigured.CONFIGURED);
        service.setCharacteristic(
            this.api.hap.Characteristic.InputSourceType, this.api.hap.Characteristic.InputSourceType.TUNER);
        service.setCharacteristic(this.api.hap.Characteristic.CurrentVisibilityState,
            this.api.hap.Characteristic.CurrentVisibilityState.SHOWN);
                            
        service.getCharacteristic(this.api.hap.Characteristic.ConfiguredName)
            .on('set', (name, callback) => {
                callback(null, name);
            });
                            
        this.accessory.addService(service);
        this.tvService!.addLinkedService(service);
    }

    setupApplication(application: PhilipsApp) {
        let i = Object.keys(this.configuredApps).length;
        this.configuredApps[i] = {'name': application.label, 'type': 'app'};
        this.appPackageToId.set(application.intent.component.packageName, i);
        const service = new this.api.hap.Service.InputSource(this.accessory.displayName + application.label, application.label);
                    
        service.setCharacteristic(this.api.hap.Characteristic.Identifier, i++);
        service.setCharacteristic(this.api.hap.Characteristic.ConfiguredName, application.label);
        service.setCharacteristic(this.api.hap.Characteristic.IsConfigured, this.api.hap.Characteristic.IsConfigured.CONFIGURED);
        service.setCharacteristic(this.api.hap.Characteristic.InputSourceType,
            this.api.hap.Characteristic.InputSourceType.APPLICATION);
        service.setCharacteristic(this.api.hap.Characteristic.CurrentVisibilityState,
            this.api.hap.Characteristic.CurrentVisibilityState.SHOWN);
                    
        service.getCharacteristic(this.api.hap.Characteristic.ConfiguredName)
            .on('set', (name, callback) => {
                callback(null, name);
            });
                    
        this.accessory.addService(service);
        this.tvService!.addLinkedService(service);
    }

    async getOn(callback: CharacteristicGetCallback) {
        callback(null, Number(this.on));
    }

    async setOn(value: CharacteristicValue, callback: CharacteristicSetCallback) {
        try {
            callback(null);
            this.log.info('Turn on TV:' + value);
            if (value as boolean) {
                await this.tv.turnOn();
            } else {
                await this.tv.setPowerState(value as boolean);
            }
        } catch (err) {
            if (this.config.debug) {
                this.log.debug('setOn:' + err);
            }
        }
    }

    async getMute(callback: CharacteristicGetCallback) {
        callback(null, this.volume === 0);
    }

    async setMute(value: CharacteristicValue, callback: CharacteristicSetCallback) {
        try {
            const result = await this.tv.setMute(value as boolean);
            if (!value) {
                await this.tv.setVolumePercentage(this.lastPositiveVolume);
            }
            callback(null, result.muted as boolean);
        } catch (err) {
            callback(err);
        }
    }

    async getVolume(callback: CharacteristicGetCallback) {
        callback(null, this.volume);
    }

    async setVolume(value: CharacteristicValue, callback: CharacteristicSetCallback) {
        this.volume = value as number;
        callback(null);

        if (this.volumeDebounceTimer) {
            clearTimeout(this.volumeDebounceTimer);
        }

        this.volumeDebounceTimer = setTimeout(async () => {
            try {
                await this.tv.setVolumePercentage(value as number);
            } catch (err) {
                this.log.error('Failed to set volume:', err);
            }
        }, 500);
    }

    async sendVolumeControl(remoteKey: CharacteristicValue, callback: CharacteristicSetCallback) {
        try {
            if (remoteKey === this.api.hap.Characteristic.VolumeSelector.INCREMENT) {
                await this.tv.sendKey('VolumeUp');
            } else if (remoteKey === this.api.hap.Characteristic.VolumeSelector.DECREMENT) {
                await this.tv.sendKey('VolumeDown');
            }
            callback(null, remoteKey);
        } catch (err) {
            callback(err);
        }
    }

    private initializeKeyMap() {
        const keyMapArray = [
            [this.api.hap.Characteristic.RemoteKey.REWIND, 'Rewind'],
            [this.api.hap.Characteristic.RemoteKey.FAST_FORWARD, 'FastForward'],
            [this.api.hap.Characteristic.RemoteKey.NEXT_TRACK, 'Next'],
            [this.api.hap.Characteristic.RemoteKey.PREVIOUS_TRACK, 'Previous'],
            [this.api.hap.Characteristic.RemoteKey.ARROW_UP, 'CursorUp'],
            [this.api.hap.Characteristic.RemoteKey.ARROW_LEFT, 'CursorLeft'],
            [this.api.hap.Characteristic.RemoteKey.ARROW_RIGHT, 'CursorRight'],
            [this.api.hap.Characteristic.RemoteKey.ARROW_DOWN, 'CursorDown'],
            [this.api.hap.Characteristic.RemoteKey.SELECT, 'Confirm'],
            [this.api.hap.Characteristic.RemoteKey.BACK, 'Back'],
            [this.api.hap.Characteristic.RemoteKey.EXIT, 'Exit'],
            [this.api.hap.Characteristic.RemoteKey.PLAY_PAUSE, 'PlayPause'],
            [this.api.hap.Characteristic.RemoteKey.INFORMATION, 'Home'],
        ];

        for (const key of keyMapArray) {
            this.keyMap.set(key[0], key[1] as string);
        }
    }

    async sendKey(remoteKey: CharacteristicValue, callback: CharacteristicSetCallback) {
        // https://developers.homebridge.io/#/characteristic/RemoteKey
        // https://github.com/eslavnov/pylips/wiki/Input-key-(POST)
        
        let key = '';
        if (this.config.alternatingPlayPause && remoteKey === this.api.hap.Characteristic.RemoteKey.PLAY_PAUSE) {
            if (this.lastPlayPause === 'Pause') {
                key = 'Play';
                this.lastPlayPause = 'Play';
            } else {
                key = 'Pause';
                this.lastPlayPause = 'Pause';
            }
        } else {
            if (this.keyMap.has(remoteKey)) {
                key = this.keyMap.get(remoteKey) as string;
            } else {
                this.log.error('[' + this.config.name + '] Unsupported key ' + remoteKey);
            }
        }

        try {
            await this.tv.sendKey(key);
            callback(null, remoteKey);
        } catch (err) {
            callback(err);
        }
    }

    async getCurrentActivity(callback: CharacteristicGetCallback) {
        const activeId = this.getActiveIdentifierFromState(this.currentApp, this.currentChannel);
        callback(null, activeId);
    }

    private getActiveIdentifierFromState(app: any, channel: any): number {
        const packageName = app.component.packageName;
        
        // Check if we are in a "TV" context (not an app)
        if (packageName === 'NA'
            || packageName === 'org.droidtv.zapster'
            || packageName === 'org.droidtv.playtv') {
            
            // Look for a configured channel matching the current channel name
            if (channel.channel && channel.channel.name && this.channelNameToId.has(channel.channel.name)) {
                return this.channelNameToId.get(channel.channel.name)!;
            }
        } else {
            // Look for a configured app matching the current package name
            if (this.appPackageToId.has(packageName)) {
                return this.appPackageToId.get(packageName)!;
            }
        }
        return 0;
    }

    async launchActivity(value: CharacteristicValue, callback: CharacteristicSetCallback) {
        callback(null);
        const appId = Number(value);
        const configuredApp = this.configuredApps[appId];

        if (!configuredApp) {
            return;
        }

        if (configuredApp.type === 'app') {
            const application = this.apps.applications.find(a => a.label === configuredApp.name);
            if (application) {
                try {
                    await this.tv.launchApplication(application as any);
                } catch (err) {
                    this.log.debug('Launch Application failed:' + err);
                }
            }
        } else if (configuredApp.type === 'channel') {
            const channel = this.channels.getObjectByName(configuredApp.name);
            const channelRequest = {'channel': channel};

            try {
                const currentChannel = await this.tv.getCurrentTVChannel();
                channelRequest['channelList'] = currentChannel.channelList;
    
                await this.tv.launchTVChannel(channelRequest as any);
            } catch (err) {
                this.log.debug('Launch TV Channel failed:' + err);
            }

        }
    }
}
