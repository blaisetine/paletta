/* Copyright 2014, Blaise Tine. */

var paletta = paletta || {};

(function () {
    'use strict'; 
    
    // The SDK is loaded on the first export, never at startup (privacy).
    var SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';

    //--
    var Facebook = function () {
        //--
        this.initialized = false;
    };

    Facebook.prototype.init = function () {
        //--
    };

    Facebook.prototype.save = function (filename, description, dataURI) {
        //--
        var that = this;
        
        //--
        description += " using Paletta!";

        //--
        function __post() {
            if (!that.initialized) {
                FB.init({ appId: '637708559671782', xfbml: false, version: 'v2.1' });
                that.initialized = true;
            }
            FB.getLoginStatus(function (response) {
                if (response.status === 'connected') {
                    that.__postImage(response.authResponse.accessToken, filename, description, dataURI);
                } else {
                    FB.login(function (response) {
                        if (response.authResponse) {
                            that.__postImage(response.authResponse.accessToken, filename, description, dataURI);
                        }
                    }, {scope: 'publish_actions,user_photos'});
                }
            });
        }

        //--
        utils.loadscript(SDK_URL, 'facebook-sdk', __post, function () {
            window.alert("couldn't load facebook sdk!");
        });
    };

    Facebook.prototype.__postImage = function (authToken, filename, description, dataURI) {
        //--
        var blob = utils.dataURItoBlob(dataURI);
        var formData = new FormData();
        formData.append('source', blob, filename);
        formData.append('message', description);
        //--
        var xhr = new XMLHttpRequest();
        xhr.open('POST', 'https://graph.facebook.com/me/photos?access_token=' + authToken, true);
        xhr.onload = function () {
            if (xhr.status == 200) {
                window.alert("the painting was successfully uploaded!");
            } else {
                window.alert("the request failed: "+xhr.statusText);
            }
        };
        xhr.onerror = function () {
            window.alert("network error!");
        };
        xhr.send(formData);
    };

    paletta.Facebook = Facebook;
}());
