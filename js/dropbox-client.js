/* Copyright 2014, Blaise Tine. */

var paletta = paletta || {};

(function () {
    'use strict';
    
    // The SDK is loaded on the first export, never at startup (privacy).
    var SDK_URL = 'https://www.dropbox.com/static/api/dropbox-datastores-1.2-latest.js';

    //--
    var _Dropbox = function () {        
        //--
        this.client = null;
    };

    _Dropbox.prototype.init = function () {
        //--        
    };

    _Dropbox.prototype.save = function (filename, dataURI) {
        //--
        var that = this;
        
        //--
        function __save() {
            //--
            var blob = utils.dataURItoBlob(dataURI);

            //--
            that.client.writeFile("/Paletta/"+filename, blob, function (error, stat) {
                if (error) {
                    window.alert(error);
                } else {
                    window.alert("the painting was successfully uploaded!");
                }
            });
        }
        
        function __connect() {
            if (that.client) {
                __save();
                return;
            }
            that.client = new Dropbox.Client({
               key: "bt33af66aedxu03",
               secret: "a63rio09c0brpr2",
               sandbox: true
            });
            var driver = new Dropbox.AuthDriver.Redirect({rememberUser: true});
            that.client.authDriver(driver);
            that.client.authenticate(function (error, client) {
                if (error) {
                    that.client = null;
                    window.alert(error);  // Something went wrong.
                    return;
                }
                __save();
            });
        }

        //--
        utils.loadscript(SDK_URL, 'dropbox-sdk', __connect, function () {
            window.alert("couldn't load dropbox sdk!");
        });
    };

    paletta.Dropbox = _Dropbox;
}());
