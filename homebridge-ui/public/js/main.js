/*global $, homebridge :writable*/

let configs = [];
let tv = {};
let pairTimestamp = 0;

const validate = {
    mac: /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/,
    ip: /^(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/,
    pin: /^[0-9]{4}$/
};

function resetUI() {
    $('.card').hide();
    homebridge.hideSchemaForm();
}

function showSchemaEditor() {
    homebridge.showSchemaForm();
}

$('.startPairingProcess').each(function () {
    $(this).on('click', () => {
        $('.card').hide();
        $('#pairing').show();
    
        if (tv.ip) {
            $('#ip').val(tv.ip)
        }
    
        if (tv.macAddress) {
            $('#mac').val(tv.macAddress)
        }
    
        if (tv.name) {
            $('#name').val(tv.name)
        }
    });
});

$('#startPair').on('click', async () => {
    if (!validate.ip.test($('#ip').val())) {
        homebridge.toast.error('There is no valid ip configured for this tv!', 'Error');
        return
    }

    if (!$('#name').val()) {
        homebridge.toast.error('Missing name', 'Error');
        return
    }

    if ($('#mac').val() && !validate.mac.test($('#mac').val())) {
        homebridge.toast.error('There is no valid MAC Address configured for this tv!', 'Error');
        return;
    }

    try {
        const macValue = $('#mac').val();
        let result = await homebridge.request('/startpair', {
            'ip': $('#ip').val(),
            'macAddress': macValue ? macValue.toUpperCase() : null,
        });
        if (result.status === 0) {
            tv['ip'] = $('#ip').val(),
            tv['macAddress'] = $('#mac').val(),
            tv['name'] = $('#name').val(),

            pairTimestamp = result.timestamp;
            $('.card').hide();
            $('#pairAuthentication').show();
        }
        else {
            let errorMsg = result.errorCode || 'Unknown error';
            if (errorMsg.includes('ETIMEDOUT') || errorMsg.includes('ESOCKETTIMEDOUT')) {
                errorMsg = 'Connection timed out. Please ensure the TV is ON and connected to the network.';
            } else if (errorMsg.includes('EHOSTUNREACH')) {
                errorMsg = 'TV is unreachable. Check the IP address.';
            } else if (errorMsg.includes('ECONNREFUSED')) {
                errorMsg = 'Connection refused. The TV might not support this API version.';
            }
            homebridge.toast.error(errorMsg, 'Pairing Failed');
        }
    } catch (err) {
        homebridge.toast.error(err.message, 'Error');
    }
});

$("#pairAuthenticationButton").on('click', async () => {
    if (!validate.pin.test($('#pin').val())) {
        homebridge.toast.error('Wrong PIN', 'Error');
    } else {
        try {
            let result = await homebridge.request('/authgrant', {
                ip: $('#ip').val(),
                pin: $('#pin').val(),
                timestamp: pairTimestamp
            });

            if (result.status === 0) {
                tv['apiUser'] = result.login;
                tv['apiPass'] = result.password;
                if (result.apiVersion) {
                    tv['apiVersion'] = result.apiVersion;
                }
                console.log(configs)
                configs[0].tvs.push(tv);
                await homebridge.updatePluginConfig(configs);
                await homebridge.savePluginConfig();
                $('.card').hide();
                $('#login').html(tv.apiUser)
                $('#password').html(tv.apiPass)
                if (result.apiVersion) {
                    $('#password').parent().append(`<p><strong>API Version:</strong> <span class="font-weight-bold">${result.apiVersion}</span></p>`);
                }
                $('#pairSuccess').show();
            } else {
                homebridge.toast.error('Error ' + result.errorCode);
            }
        } catch (err) {
            homebridge.toast.error(err.message, 'Error');
        }
    }
});

(async () => {
    try {
        configs = await homebridge.getPluginConfig();
        console.log(configs)
        if (!configs.length) {
            configs = [{
                "debug": false,
                "configVersion": 1,
                "tvs": []
            }];
        } else {
            // Migration: mac -> macAddress
            let configChanged = false;
            if (configs[0].tvs) {
                configs[0].tvs.forEach(tv => {
                    if (Object.prototype.hasOwnProperty.call(tv, 'mac')) {
                        if (tv.mac && !tv.macAddress) {
                            tv.macAddress = tv.mac;
                        }
                        delete tv.mac;
                        configChanged = true;
                    }
                });
            }

            if (configChanged) {
                await homebridge.updatePluginConfig(configs);
                await homebridge.savePluginConfig();
            }

            configs[0].tvs.forEach((tv, index) => {
                $('#tvs').prepend(`
                    <div class="d-flex mb-3">
                        <button id="editTv${index}" class="btn btn-secondary btn-lg flex-grow-1 mr-2">Edit "${tv.name}"</button>
                        <button id="deleteTv${index}" class="btn btn-danger btn-lg">Delete</button>
                    </div>
                `);
            })

            configs[0].tvs.forEach((tv, index) => {
                $('#editTv' + index).on('click', () => {
                    $('.card').hide();
                    // Open the schema form editor directly for editing existing TVs
                    homebridge.showSchemaForm();
                });

                $('#deleteTv' + index).on('click', async () => {
                    // eslint-disable-next-line no-alert
                    // Use a custom modal or just proceed for now since window.confirm is blocked
                    // Ideally we would use a Bootstrap modal here, but for simplicity in this context:
                    
                    // Create a temporary confirmation UI
                    const originalHtml = $('#deleteTv' + index).html();
                    const btn = $('#deleteTv' + index);
                    
                    if (btn.hasClass('btn-danger')) {
                        btn.removeClass('btn-danger').addClass('btn-warning').html('Confirm?');
                        
                        // Reset after 3 seconds if not clicked
                        setTimeout(() => {
                            btn.addClass('btn-danger').removeClass('btn-warning').html(originalHtml);
                        }, 3000);
                        return;
                    }

                    // If we are here, it means the user clicked "Confirm?"
                    try {
                        if (tv.macAddress) {
                            await homebridge.request('/deleteAccessoryCache', { macAddress: tv.macAddress, name: tv.name });
                        }
                    } catch (e) {
                        console.error('Failed to delete cache:', e);
                    }

                    configs[0].tvs.splice(index, 1);
                    await homebridge.updatePluginConfig(configs);
                    await homebridge.savePluginConfig();
                    homebridge.toast.success('TV deleted successfully.');
                    window.location.reload();
                });
            })
        }
        $('#connectNewTV').on('click', () => {
            $('.card').hide();
            tv = {};
            $('#instructions').show();
        });

        $('.card').hide();
        $('#welcome').show();
    } catch {
        console.log("ERROR");
    }
})();