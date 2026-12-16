/* Copyright 2012, Blaise Tine. */

export { Touch, TouchEvent } from './touch.js';
export { matrix } from './matrix.js';

function ceilE(value) {
    var ivalue = Math.ceil(value);
    return (ivalue % 2 == 0) ? ivalue : (ivalue + 1);
}

//--
var hexDigits = new Array("0","1","2","3","4","5","6","7","8","9","a","b","c","d","e","f");

function rgba2bgra(rgba) {
    return (rgba & 0xff00ff00) | ((rgba >> 16) & 0x000000ff) | ((rgba << 16) & 0x00ff0000);
}

function hex(x) {
    return isNaN(x) ? "00" : hexDigits[(x - x % 16) / 16] + hexDigits[x % 16];
}

function csscolor2hex(color) {
    //--
    var rgb = color.match(/^rgb\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)\)$/);
    if (rgb != null) {
        return "#" + hex(rgb[1]) + hex(rgb[2]) + hex(rgb[3]);
    }
    var rgba = color.match(/^rgba\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*[\d.]+\)$/);
    if (rgba != null) {
        return "#" + hex(+rgba[1]) + hex(+rgba[2]) + hex(+rgba[3]);
    }
    var hsl = color.match(/^hsla?\(([\d.]+)\s*,\s*([\d.]+)%?\s*,\s*([\d.]+)%?\s*(?:,\s*[\d.]+\s*)?\)$/);
    if (hsl != null) {
        return rgb2hex(hsl2rgb({h: +hsl[1] % 360, s: +hsl[2], l: +hsl[3]}));
    }
    return color;
}

function distance(x0, y0, x1, y1) {
    //--
    var dx = x1 - x0;
    var dy = y1 - y0;
    return Math.sqrt(dx * dx + dy * dy);
}

function angle(x0, y0, x1, y1) {
    //--
    var dx = x1 - x0;
    var dy = y1 - y0;
    return Math.atan2(dy, dx);
}

function rgb2hex(rgb) {
    return "#" + (0x1000000 | (rgb & 0x00ffffff)).toString(16).substring(1);
}

function hex2rgb(hex) {
    return parseInt(((hex.indexOf("#") > -1) ? hex.substring(1) : hex), 16);
}

function hsl2rgb(hsl) {
    // reference: http://www.rapidtables.com/convert/color/hsl-to-rgb.htm
    // h [0-360)
    // s [0-100]
    // l [0-100]
    var h = hsl.h / 60;
    var s = hsl.s / 100;
    var l = hsl.l / 100;
    //--
    var c  = (1 - Math.abs(2*l - 1)) * s;
    var m  = l - 0.5 * c;
    var ih = Math.floor(h);
    var f  = h - ih;
    var x0 = c * f;
    var x1 = c * (1 - f);
    //--
    var r, g, b;
    switch (ih) {
    default:
    case 0: r = c;  g = x0; b = 0;  break;
    case 1: r = x1; g = c;  b = 0;  break;
    case 2: r = 0;  g = c;  b = x0; break;
    case 3: r = 0;  g = x1; b = c;  break;
    case 4: r = x0; g = 0;  b = c;  break;
    case 5: r = c;  g = 0;  b = x1; break;
    }
    //--
    r = Math.round((r + m) * 255);
    g = Math.round((g + m) * 255);
    b = Math.round((b + m) * 255);
    return (r << 16) | (g << 8) | b;
}

function rgb2hsv(rgb) {
    // reference: http://www.rapidtables.com/convert/color/rgb-to-hsv.htm
    var __scale_255_to_1 = 1.0 / 255;
    var r = ((rgb >> 16) & 0xff) * __scale_255_to_1;
    var g = ((rgb >> 8) & 0xff) * __scale_255_to_1;
    var b = (rgb & 0xff) * __scale_255_to_1;
    //--
    var min = Math.min(r, g, b);
    var max = Math.max(r, g, b);
    var d = max - min;
    //--
    var h, s, v;
    v = max;
    if (d == 0) {
        h = 0; s = 0;
    } else {
        s = d / max;
        if (max == r) {
            h = (g - b) / d;
        } else
        if (max == g) {
            h = (b - r) / d + 2;
        } else {
            h = (r - g) / d + 4;
        }
        h *= 60;
        if (h < 0) {
            h += 360;
        }
    }
    //--
    s = Math.round(s * 100);
    v = Math.round(v * 100);
    return {h:h, s:s, v:v};
}

function hsv2rgb(hsv) {
    // reference: http://www.rapidtables.com/convert/color/hsv-to-rgb.htm
    // h [0-360)
    // s [0-100]
    // v [0-100]
    var h = hsv.h / 60;
    var s = hsv.s / 100;
    var v = hsv.v / 100;
    //--
    var c  = v * s;
    var m  = v - c;
    var ih = Math.floor(h);
    var f  = h - ih;
    var x0 = c * f;
    var x1 = c * (1 - f);
    //--
    var r, g, b;
    switch (ih) {
    default:
    case 0: r = c;  g = x0; b = 0;  break;
    case 1: r = x1; g = c;  b = 0;  break;
    case 2: r = 0;  g = c;  b = x0; break;
    case 3: r = 0;  g = x1; b = c;  break;
    case 4: r = x0; g = 0;  b = c;  break;
    case 5: r = c;  g = 0;  b = x1; break;
    }
    //--
    r = Math.round((r + m) * 255);
    g = Math.round((g + m) * 255);
    b = Math.round((b + m) * 255);
    return (r << 16) | (g << 8) | b;
}

function generateThumbNail(canvas, size, contentType) {
    //--
    var tmp_canvas = document.createElement('canvas');
    var context = tmp_canvas.getContext('2d');
    var scale = Math.min(1.0, size / ((canvas.width > canvas.height) ? canvas.width : canvas.height));
    tmp_canvas.width = canvas.width * scale;
    tmp_canvas.height = canvas.height * scale;
    context.globalCompositeOperation='copy';
    context.drawImage(canvas, 0, 0, tmp_canvas.width, tmp_canvas.height);
    return tmp_canvas.toDataURL(contentType);
}

function dataURItoBlob(dataURI) {
    //--
    var byte_string = window.atob(dataURI.split(',')[1]);
    var mime_string = dataURI.split(',')[0].split(':')[1].split(';')[0];
    var len = byte_string.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; ++i) {
        bytes[i] = byte_string.charCodeAt(i);
    }
    return new Blob([bytes], {type: mime_string});
}

function isLittleEndian() {
    //--
    var a8  = new Uint8Array(2);
    var a16 = new Uint16Array(a8.buffer);
    a16[0] = 0x80ff;
    return (a8[0] == 0xff);
}

function saveAs(blob, filename) {
    //--
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.download = filename;
    link.href = url;
    link.onclick = function (e) {
        document.body.removeChild(e.target);
        setTimeout(function () { URL.revokeObjectURL(url); }, 0);
    };
    document.body.appendChild(link);
    link.click();
}

export { ceilE, csscolor2hex, rgba2bgra, rgb2hex, hex2rgb, hsl2rgb, hsv2rgb, rgb2hsv, saveAs, isLittleEndian, distance, angle, generateThumbNail, dataURItoBlob };
