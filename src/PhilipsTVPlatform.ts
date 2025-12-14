import { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { PhilipsTVAccessory, PhilipsTVPluginConfig} from './PhilipsTVAccessory';
import { validate } from './validate';

export class PhilipsAndroidTVPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;
  public readonly accessories: PlatformAccessory[] = [];

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
      this.log.debug('Finished initializing platform:', this.config.name);

      this.api.on('didFinishLaunching', () => {
          log.debug('Executed didFinishLaunching callback');
          this.discoverDevices();
      });
  }

  configureAccessory(accessory: PlatformAccessory) {
      this.log.info('Loading accessory from cache:', accessory.displayName);
      this.accessories.push(accessory);
  }

  async discoverDevices() {
      if (!this.config.tvs || !Array.isArray(this.config.tvs)) {
          return;
      }

      const activeUUIDs: string[] = [];

      const promises = this.config.tvs.map(async (tv) => {
          if (!this.validateTV(tv)) {
              return;
          }

          // Backwards compatibility for old config schema (if user manually edited config.json to use 'mac')
          if (!tv.macAddress && (tv as any).mac) {
              tv.macAddress = (tv as any).mac;
          }

          // Normalize MAC
          if (tv.macAddress) {
              tv.macAddress = tv.macAddress.toUpperCase();
          }

          // Generate UUID based on MAC if available, otherwise Name
          const uniqueId = tv.macAddress || tv.name;
          const uuid = this.api.hap.uuid.generate(uniqueId);
          
          // TV Accessory (External)
          const accessory = new this.api.platformAccessory(tv.name, uuid, this.api.hap.Categories.TELEVISION);
          const tvConfig = this.createPhilipsTVConfig(tv);
          const tvAccessory = new PhilipsTVAccessory(this.log, this.api, accessory, tvConfig);

          try {
              await tvAccessory.fetchTVData();
              await tvAccessory.setupPlatformAccessory();
              this.api.publishExternalAccessories(PLUGIN_NAME, [accessory]);

              // Handle Bridged Accessories
              if (tv.dedicatedVolumeLightbulb) {
                  this.log.info(`[${tv.name}] Setting up dedicated volume lightbulb`);
                  await this.setupBridgedAccessory(
                      tv.name + ' Volume',
                      uniqueId + '.volume',
                      this.api.hap.Categories.LIGHTBULB,
                      this.api.hap.Service.Lightbulb,
                      (service) => {
                          service.getCharacteristic(this.api.hap.Characteristic.On)
                              .on('get', (callback) => {
                                  tvAccessory.getMute((err, value) => {
                                      if (err) {
                                          callback(err);
                                      } else {
                                          callback(null, !value);
                                      }
                                  });
                              })
                              .on('set', (value, callback) => {
                                  tvAccessory.setMute(!value, callback);
                              });

                          service.getCharacteristic(this.api.hap.Characteristic.Brightness)
                              .on('get', tvAccessory.getVolume.bind(tvAccessory))
                              .on('set', tvAccessory.setVolume.bind(tvAccessory));
                      },
                      activeUUIDs,
                  );
              }

              if (tv.dedicatedMuteSwitch) {
                  this.log.info(`[${tv.name}] Setting up dedicated mute switch`);
                  await this.setupBridgedAccessory(
                      tv.name + ' Mute Switch',
                      uniqueId + '.mute',
                      this.api.hap.Categories.SWITCH,
                      this.api.hap.Service.Switch,
                      (service) => {
                          service.getCharacteristic(this.api.hap.Characteristic.On)
                              .on('get', tvAccessory.getMute.bind(tvAccessory))
                              .on('set', tvAccessory.setMute.bind(tvAccessory));
                      },
                      activeUUIDs,
                  );
              }

          } catch (err) {
              this.log.error(`[${tv.name}] Failed to initialize TV:`, err);
          }
      });

      await Promise.all(promises);

      // Cleanup stale accessories
      const staleAccessories = this.accessories.filter(acc => !activeUUIDs.includes(acc.UUID));
      if (staleAccessories.length > 0) {
          this.log.info('Removing stale accessories:', staleAccessories.map(acc => acc.displayName));
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, staleAccessories);
      }
  }

  validateTV(tv: any): boolean {
      if (!tv.name) {
          this.log.error('One of TVs does not have a configured name');
          return false;
      }
      if (!tv.ip || !validate.ip.test(tv.ip)) {
          this.log.error(`[${tv.name}] IP Address is not set or invalid.`);
          return false;
      }
      if (tv.macAddress && !validate.mac.test(tv.macAddress)) {
          this.log.error(`[${tv.name}] MAC Address is invalid.`);
          return false;
      }
      if (!tv.apiUser || !tv.apiPass) {
          this.log.error(`[${tv.name}] API Credentials not set. Pair TV first.`);
          return false;
      }
      return true;
  }

  createPhilipsTVConfig(tv: any): PhilipsTVPluginConfig {
      return {
          debug: this.config.debug,
          name: tv.name,
          ip: tv.ip,
          macAddress: tv.macAddress,
          apiVersion: Number(tv.apiVersion),
          wakeUntilAPIReadyCounter: Number(tv.wakeUntilAPIReadyCounter),
          apiUser: tv.apiUser,
          apiPass: tv.apiPass,
          alternatingPlayPause: tv.alternativePlayPause || false,
          broadcastIP: tv.broadcastIP,
          channels: {
              useFavorites: tv.channels?.useFavorites || false,
              includeAll: tv.channels?.includeAll || false,
              favoriteListId: tv.channels?.favoriteListId || 1,
              channels: tv.channels?.channels || [],
          },
          apps: tv.apps || [],
          wakeOnLanTimeout: tv.wakeOnLanTimeout || this.config.wakeOnLanTimeout || 1000,
          wakeOnLanRequests: tv.wakeOnLanRequests || this.config.wakeOnLanRequests || 1,
      };
  }

  private async setupBridgedAccessory(
      displayName: string,
      uuidSeed: string,
      category: any,
      serviceType: any,
      configureService: (service: Service) => void,
      activeUUIDs: string[],
  ) {
      const uuid = this.api.hap.uuid.generate(uuidSeed);
      activeUUIDs.push(uuid);

      let accessory = this.accessories.find(acc => acc.UUID === uuid);

      if (accessory) {
          this.log.info('Restoring existing accessory from cache:', displayName);
          accessory.displayName = displayName;
      } else {
          this.log.info('Adding new accessory:', displayName);
          accessory = new this.api.platformAccessory(displayName, uuid, category);
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
          this.accessories.push(accessory);
      }

      const service = accessory.getService(serviceType) || accessory.addService(serviceType, displayName);
      configureService(service);
  }
}