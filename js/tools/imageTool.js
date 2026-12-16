/* Copyright 2012, Blaise Tine. */

import { toast } from '../ui/toast.js';

//--
var ImageTool = function () {
    //--
};

ImageTool.prototype.init = function () {
    //--
    var that = this;

    //--
    var fileInput = document.createElement('input');
    fileInput['id']     = "imageTool-file";
    fileInput['type']   = "file";
    fileInput['accept'] = "image/*";
    this.widget.button.appendChild(fileInput);

    //--
    var file = document.getElementById('imageTool-file');
    file.addEventListener('click', function (e) { if (blocked()) e.preventDefault(); }, false);
    file.addEventListener('change', function (e) { that.__onLoadFromLocalDrive(e.target.files[0]); }, false);
};

// An image is added as a new layer outside the strokes a session (or a recording) numbers: it would
// show on this screen only, and be missing from the recording.
function blocked() {
    //--
    var collab = app.collabUI;
    if (collab && collab.isSessionActive) {
        toast('Images can’t be added while painting together.');
        return true;
    }
    if (collab && collab.isRecording) {
        toast('Stop recording to add an image.');
        return true;
    }
    return false;
}

ImageTool.prototype.open = function () {
    //--
    return false;
};

ImageTool.prototype.__onLoadFromLocalDrive = function (file) {
    //--
    var url = URL.createObjectURL(file);
    app.device.drawImage(url, function () { URL.revokeObjectURL(url); });
};

export { ImageTool };
