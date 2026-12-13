/* Copyright 2014, Blaise Tine. */

// Dev tool: replays a recorded trace named by `?playback=<file>`, a same-origin relative path
// (e.g. ?playback=playback.json).
var Playback = function (url) {
    //--
    var relative = typeof url === 'string' && /^[\w./-]+$/.test(url) && url.indexOf('//') < 0 && url.indexOf('..') < 0;
    this.url       = relative ? url : null;
    this.enabled   = relative;
    this.jsonObj   = null;
    this.autostart = false;
};

Playback.prototype.init = function () {
    //--
    var that = this;
    //--
    if (!this.enabled) {
        return;
    }
    //--
    var xhr = new XMLHttpRequest();
    xhr.onreadystatechange = function () {
        if (xhr.readyState == 4 && xhr.status == 200) {
            that.jsonObj = JSON.parse(xhr.responseText);
            if (that.autostart) {
                that.run();
            }
        }
    };
    xhr.open("GET", this.url, true);
    xhr.send();
};

Playback.prototype.run = function () {
    //--
    if (this.jsonObj == null) {
        this.autostart = true;
        return;
    }
    //--
    var cmds = this.jsonObj.commands;
    for (var i = 0, n = cmds.length; i < n; ++i) {
        var cmd = cmds[i];
        switch (cmd.id) {
        case "newProject":
            app.device.newProject(cmd.canvasWidth, cmd.canvasHeight, cmd.bgColor);
            app.gallery.close();
            break;
        case "openProject":
            app.device.openProject(cmd.projectID, function () { app.gallery.close(); });
            break;
        case "setPaintTool":
            app.device.setPaintTool(cmd.paintTool);
            break;
        case "setBrushColor":
            app.device.setBrushColor(cmd.color);
            break;
        case "setBrushOpacity":
            app.device.setBrushOpacity(cmd.opacity, cmd.paintTool);
            break;
        case "setBrushSize":
            app.device.setBrushSize(cmd.paintTool, cmd.size);
            break;
        case "cleanBrush":
            app.device.cleanBrush();
            break;
        case "beginStroke":
            app.device.beginStroke(cmd.pageX, cmd.pageY, cmd.pressure, cmd.pointerType);
            break;
        case "moveStroke":
            app.device.moveStroke(cmd.pageX, cmd.pageY, cmd.pressure);
            break;
        case "endStroke":
            app.device.endStroke();
            break;
        case "updateTransform":
            var cvTransform = {tx: cmd.tx, ty: cmd.ty, s: cmd.s, r: cmd.r};
            app.device.updateTransform(cvTransform);
            break;
        case "drawImage":
            app.device.drawImage(cmd.url);
            break;
        }
    }
};

export { Playback };
