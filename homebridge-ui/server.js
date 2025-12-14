const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { PhilipsTV } = require('@konradknitter/philipsandroidtv');
const { post } = require('@konradknitter/philipsandroidtv/dist/requestHelpers');
const { createUniquePairRequestPayload } = require('@konradknitter/philipsandroidtv/dist/cmds/pair');
const { prepareAuthenticationRequestPayload } = require('@konradknitter/philipsandroidtv/dist/cmds/auth');
const fs = require('fs');
const path = require('path');

class UiServer extends HomebridgePluginUiServer {
    constructor() {
        super();

        this.requestPair = this.requestPair.bind(this);
        this.authenticateRequest = this.authenticateRequest.bind(this);
        this.deleteAccessoryCache = this.deleteAccessoryCache.bind(this);

        this.onRequest('/startpair', this.requestPair);
        this.onRequest('/authgrant', this.authenticateRequest);
        this.onRequest('/deleteAccessoryCache', this.deleteAccessoryCache);

        this.ready();
    }

    async deleteAccessoryCache(query) {
        if (!query.macAddress) {
            return { status: 1, message: 'No MAC address provided' };
        }

        const macClean = query.macAddress.replace(/:/g, '').toUpperCase();
        const persistDir = path.join(this.homebridgeStoragePath, 'persist');
        const results = [];
        const errors = [];

        // Helper to delete file safely
        const deleteFile = (filePath, fileName) => {
            try {
                if (fs.existsSync(filePath)) {
                    fs.unlinkSync(filePath);
                    results.push(fileName);
                    return true;
                }
            } catch (e) {
                errors.push(`${fileName}: ${e.message}`);
            }
            return false;
        };

        // 1. Try deleting by MAC filename (Standard & Lowercase)
        const filesToCheck = [
            `AccessoryInfo.${macClean}.json`,
            `IdentifierCache.${macClean}.json`,
            `AccessoryInfo.${macClean.toLowerCase()}.json`,
            `IdentifierCache.${macClean.toLowerCase()}.json`
        ];

        filesToCheck.forEach(file => deleteFile(path.join(persistDir, file), file));

        // 2. If nothing deleted and we have a name, try scanning for the name
        if (results.length === 0 && query.name) {
            this.scanAndDeleteByName(persistDir, query.name, results, errors, deleteFile);
        }

        if (results.length > 0) {
            return { status: 0, message: `Deleted: ${results.join(', ')}` };
        } else if (errors.length > 0) {
            return { status: 1, message: `Errors: ${errors.join(', ')}` };
        } else {
            return { status: 0, message: `No cache files found for ${macClean} in ${persistDir}` };
        }
    }

    scanAndDeleteByName(persistDir, targetName, results, errors, deleteFile) {
        const foundNames = [];
        try {
            const files = fs.readdirSync(persistDir);
            for (const file of files) {
                if (!file.startsWith('AccessoryInfo.') || !file.endsWith('.json')) continue;

                const filePath = path.join(persistDir, file);
                try {
                    const content = fs.readFileSync(filePath, 'utf8');
                    const data = JSON.parse(content);
                    
                    if (!data.displayName) continue;

                    foundNames.push(`${data.displayName} (${file})`);
                    
                    const displayName = data.displayName.toLowerCase();
                    const queryName = targetName.toLowerCase();
                    
                    if (displayName === queryName || displayName.startsWith(queryName)) {
                        // Found it! Delete this file
                        deleteFile(filePath, file);

                        // Delete corresponding IdentifierCache
                        const idPart = file.replace('AccessoryInfo.', '').replace('.json', '');
                        const idCacheFile = `IdentifierCache.${idPart}.json`;
                        deleteFile(path.join(persistDir, idCacheFile), idCacheFile);
                        
                        return; // Stop after finding the first match
                    }
                } catch (parseErr) {
                    // Ignore parse errors
                }
            }
        } catch (scanErr) {
            errors.push(`Scan failed: ${scanErr.message}`);
        }

        if (results.length === 0 && foundNames.length > 0) {
            errors.push(`No match for "${targetName}". Found: ${foundNames.join(', ')}`);
        }
    }

    async requestPair(query) {
        try {
            const mac = query.macAddress ? query.macAddress.toUpperCase() : null;
            this.tv = new PhilipsTV(query.ip, mac, { user: '', pass: '' }, {
                apiVersion: 6
            });
            const result = await this.tv.requestPair();

            return {
                'status': 0,
                'timestamp': result.timestamp
            }
        } catch (e) {
            // Try fallback to port 1925 (API v1) if connection refused on 1926
            if (e.message && (e.message.includes('ECONNREFUSED') || e.message.includes('ETIMEDOUT'))) {
                try {
                    const pair_url = 'http://' + query.ip + ':1925/1/pair/request';
                    const pair_payload = createUniquePairRequestPayload();
                    const pair_result = await post(pair_url, JSON.stringify(pair_payload));
                    const pair_response = JSON.parse(pair_result);

                    this.fallbackAuth = {
                        user: pair_payload.device_id,
                        pass: pair_response.auth_key,
                        apiVersion: 1,
                        port: 1925,
                        protocol: 'http'
                    };

                    return {
                        'status': 0,
                        'timestamp': pair_response.timestamp
                    }
                } catch (fallbackError) {
                    // Fallback failed, return original error
                }
            }

            return {
                'status': 1,
                'errorCode': e.message || JSON.stringify(e)
            }
        }
    }

    async authenticateRequest(query) {
        if (this.fallbackAuth) {
            try {
                const auth_url = `${this.fallbackAuth.protocol}://${this.tv.ip}:${this.fallbackAuth.port}/${this.fallbackAuth.apiVersion}/pair/grant`;
                const auth_payload = prepareAuthenticationRequestPayload(query.timestamp, query.pin, this.fallbackAuth.user, this.fallbackAuth.pass);
                await post(auth_url, JSON.stringify(auth_payload), this.fallbackAuth);
                
                return {
                    'status': 0,
                    'login': this.fallbackAuth.user,
                    'password': this.fallbackAuth.pass,
                    'apiVersion': this.fallbackAuth.apiVersion
                }
            } catch (e) {
                return {
                    'status': 1,
                    'errorCode': e.message || JSON.stringify(e)
                }
            }
        }

        const response = await this.tv.authorizePair(query.timestamp, query.pin)
        return {
            'status': 0,
            'login': response.apiUser,
            'password': response.apiPass,
        }
    }
}


(() => {
    return new UiServer();
})();