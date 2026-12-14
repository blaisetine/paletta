/* Copyright 2014, Blaise Tine. */

// The Help panel: a short guide in tabs (index.html #help), opened by the toolbar's "?" button, and
// once by itself, on Getting started, the first time the user opens a painting. The last tab read is
// remembered. Keys: Left and Right move between the tabs, Home and End go to the first and the last.

var TABS = ['start', 'painting', 'colour', 'canvas', 'layers', 'reference', 'saving', 'shortcuts', 'about'];

var Info = function () {
    //--
    this.panel = null;
    this.tab = TABS[0];
    this.seen = false;          // opened once already (help.seen)
    this.isOpen = false;
};

Info.prototype.init = function () {
    //--
    var that = this;
    this.panel = document.getElementById('help');

    //--
    TABS.forEach(function (id, i) {
        var tab = document.getElementById('help-tab-' + id);
        tab.addEventListener('click', function () { that.select(id); }, false);
        // previous / next at the foot of each page
        var nav = document.createElement('div');
        nav.className = 'help-nav';
        [[-1, '‹ Previous'], [1, 'Next ›']].forEach(function (step) {
            var button = document.createElement('button');
            button.type = 'button';
            button.className = 'button help-step';
            button.textContent = step[1];
            button.dataset.step = String(step[0]);
            button.disabled = !TABS[i + step[0]];
            button.addEventListener('click', function () { that.select(TABS[i + step[0]], true); }, false);
            nav.appendChild(button);
        });
        document.getElementById('help-' + id).appendChild(nav);
    });
    document.getElementById('help-tabs').addEventListener('keydown', function (event) { that.__onKey(event); }, false);

    //--
    app.panels.register(this.panel, this, {outside: 'always'});
};

// The remembered tab and whether Help has opened once (already validated by app.preferences).
Info.prototype.restore = function (values) {
    //--
    if (TABS.indexOf(values['help.tab']) >= 0) {
        this.tab = values['help.tab'];
    }
    this.seen = (values['help.seen'] === true);
};

// Opens on `tab` (the last one read by default). Returns true: the toolbar shows the button as open.
Info.prototype.open = function (tab) {
    //--
    this.select((TABS.indexOf(tab) >= 0) ? tab : this.tab);    // before it is placed: the page sets its height
    this.isOpen = true;
    app.panels.open(this);
    this.__scrollTab();
    this.__remember('help.seen', true);
    this.seen = true;
    return true;
};

Info.prototype.close = function () {
    //--
    this.isOpen = false;
    app.panels.close(this);
};

// The first painting the user opens shows Help on Getting started, once.
Info.prototype.openFirstTime = function () {
    //--
    if (this.seen || this.isOpen) {
        return;
    }
    this.widget.opened = this.open('start');
    this.widget.button.classList.add('is-open');
};

// Shows tab `id`; `focus` moves the keyboard focus to its tab (keys, previous / next).
Info.prototype.select = function (id, focus) {
    //--
    this.tab = id;
    TABS.forEach(function (t) {
        var tab = document.getElementById('help-tab-' + t);
        var on = (t == id);
        tab.setAttribute('aria-selected', String(on));
        tab.tabIndex = on ? 0 : -1;
        document.getElementById('help-' + t).hidden = !on;
    });
    this.__scrollTab();
    if (focus) {
        document.getElementById('help-tab-' + id).focus();
    }
    document.getElementById('help-body').scrollTop = 0;
    if (id == 'about') {
        this.__showVersion();
    }
    this.__remember('help.tab', id);
};

// On a phone the tab row scrolls sideways: the current tab stays in view.
Info.prototype.__scrollTab = function () {
    //--
    var tab = document.getElementById('help-tab-' + this.tab);
    if (this.isOpen && tab.scrollIntoView) {
        tab.scrollIntoView({block: 'nearest', inline: 'nearest'});
    }
};

Info.prototype.__onKey = function (event) {
    //--
    var i = TABS.indexOf(this.tab);
    var to = {ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: TABS.length - 1}[event.key];
    if (to === undefined) {
        return;
    }
    event.preventDefault();
    this.select(TABS[(to + TABS.length) % TABS.length], true);
};

// The version is the service worker's: the build this page was served from.
Info.prototype.__showVersion = function () {
    //--
    var el = document.getElementById('help-version');
    var controller = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (!controller) {
        el.textContent = 'not installed (served from the network)';
        return;
    }
    var channel = new MessageChannel();
    channel.port1.onmessage = function (event) { el.textContent = String(event.data); };
    controller.postMessage('version', [channel.port2]);
};

Info.prototype.__remember = function (key, value) {
    //--
    if (app.preferences) {
        app.preferences.save(key, value);
    }
};

export { Info, TABS };
