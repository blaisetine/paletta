/* Copyright 2012, Blaise Tine. */

import * as utils from '../utils.js';

//--
var TouchEvent = utils.TouchEvent;

//--
var DRAG_TIMEOUT = 1000;    // a hold this long lifts the item; moving it then reorders (holdMs)
var TRANSITION_MS = 600;    // a reorder step's animation ends by then, transitionend or not
var TAP_SLOP     = 8;       // px a press may wander and still be a tap, however long it is held

var PageSlider = function () {
    //--
    this.page = null;
    this.className = null;
    this.items = [];
    this.itemSize = 0;
    this.onClick = null;
    this.onTouch = null;
    this.onMove = null;
    this.onScroll = null;       // the list scrolled: (offset, max)
    this.holdMs = DRAG_TIMEOUT;
    this.handleClass = null;    // a press on an element of this class lifts the item at once
    this.columns = 1;           // items fill columns top to bottom, `rows` to a column (the toolbar
    this.rows = 0;              // on a landscape phone); reordering is for a single column only
    this.touchHandler = null;
    this.viewportTop = 0;
    this.viewportBottom = 0;
    this.viewportSize = 0;

    //--
    this.activeIndex = 0;
    this.activeItem = null;
    this.touchHoldTimeoutID = null;
    this.touchStartX = 0;
    this.touchStartY = 0;
    this.touchPosX = 0;
    this.touchPosY = 0;
    this.onTouchEnabled = false;
    this.scrollValue = -1;
    this.scrollOffset = 0;
    this.pageSize = 0;
    this.dragEnabled = false;
    this.slideEnabled = false;
    this.dragIndex = 0;
    this.moveEnabled = false;
    this.dragTransitionEnd = null;
    this.__positionChanged = true;
    this.clickEvent = null;
};

PageSlider.prototype.init = function (page, className, itemSize) {
    //--
    var that = this;

    //--
    this.page = page;
    this.className = className;
    this.itemSize = itemSize;

    //--
    app.touch.attach(page, TouchEvent.ALL, function (event) { that.__onTouch(event); });
};

PageSlider.prototype.reset = function () {
    //--
    var page = this.page;
    while (page.firstChild) {
        page.removeChild(page.firstChild);
    }
    this.items = [];
    this.pageSize = 0;
    this.scrollOffset = 0;
    this.scrollValue = -1;
    page.style.webkitTransform = page.style.transform = '';
};

PageSlider.prototype.positionChanged = function () {
    //--
    this.__positionChanged = true;
};

PageSlider.prototype.addItem = function (index, item) {
    //--
    item.style.top = index * this.itemSize + 'px';

    //--
    var items = this.items;
    var numItems = items.length;
    if (index == numItems) {
        items.push(item);
    } else {
        for (var i = index; i < numItems; ++i) {
            items[i].style.top = (i + 1) * this.itemSize + 'px';
        }
        items.splice(index, 0, item);
    }

    //--
    this.page.appendChild(item);
    this.pageSize += this.itemSize;
};

PageSlider.prototype.removeItem = function (index) {
    //--
    var items = this.items;
    this.page.removeChild(items[index]);
    items.splice(index, 1);
    for (var i = index, n = items.length; i <n; ++i) {
        items[i].style.top = i * this.itemSize + 'px';
    }
    this.pageSize -= this.itemSize;
    if (this.scrollOffset > this.__maxScroll()) {
        this.__setScroll(this.__maxScroll());     // no empty gap below the last item
    }
};

// Scrolls the least that shows the whole item (a list that is not on screen keeps its offset).
PageSlider.prototype.scrollIntoView = function (index) {
    //--
    if (this.__positionChanged) {
        this.__updatePosition();
    }
    if (!this.viewportSize) {
        return;
    }
    var top = index * this.itemSize, bottom = top + this.itemSize;
    if (top < this.scrollOffset) {
        this.__setScroll(top);
    } else if (bottom > this.scrollOffset + this.viewportSize) {
        this.__setScroll(Math.min(bottom - this.viewportSize, this.__maxScroll()));
    }
};

// Scrolls to `offset` px, within the list (a recording's toolbar, replayed or shown). The viewport is
// measured first: measuring it later, on the next press, would scroll back to the top.
PageSlider.prototype.scrollTo = function (offset) {
    //--
    if (this.__positionChanged || !this.viewportSize) {
        this.__updatePosition();
    }
    this.__setScroll(Math.min(Math.max(offset, 0), this.__maxScroll()));
};

// Scrolls by `delta` px (a mouse wheel), within the list.
PageSlider.prototype.scrollBy = function (delta) {
    //--
    if (this.__positionChanged) {
        this.__updatePosition();
    }
    this.__setScroll(Math.min(Math.max(this.scrollOffset + delta, 0), this.__maxScroll()));
};

// The point where the current press began.
PageSlider.prototype.touchStart = function () {
    //--
    return {pageX: this.touchStartX, pageY: this.touchStartY};
};

PageSlider.prototype.moveItem = function (fromIndex, toIndex) {
    //--
    var items = this.items;
    var fromItem = items[fromIndex];
    var step = (toIndex >= fromIndex) ? 1 : -1;
    for (var i = fromIndex; i != toIndex; i += step) {
        var item = items[i + step];
        items[i] = item;
        item.style.top = i * this.itemSize + 'px';
    }
    items[toIndex] = fromItem;
    fromItem.style.top = toIndex * this.itemSize + 'px';
};

// Lays the items out in `columns` columns of equal length, top to bottom then left to right.
PageSlider.prototype.setColumns = function (columns) {
    //--
    var n = this.items.length, size = this.itemSize;
    this.columns = Math.max(1, columns);
    this.rows = Math.ceil(n / this.columns);
    for (var i = 0; i < n; ++i) {
        this.items[i].style.left = Math.floor(i / this.rows) * size + 1 + 'px';
        this.items[i].style.top = (i % this.rows) * size + 'px';
    }
    this.pageSize = this.rows * size;
    this.positionChanged();
};

// The furthest the list scrolls: its last row at the bottom of the viewport.
PageSlider.prototype.__maxScroll = function () {
    //--
    return Math.max(0, this.pageSize - this.viewportSize);
};

PageSlider.prototype.__setScroll = function (offset) {
    //--
    this.scrollOffset = offset;
    this.page.style.webkitTransform = this.page.style.transform = offset ? 'translateY(-' + offset + 'px)' : '';
    if (this.onScroll) {
        this.onScroll(offset, this.__maxScroll());
    }
};

PageSlider.prototype.getElement = function (index) {
    //--
    return this.items[index];
};

PageSlider.prototype.__updatePosition = function () {
    //--
    var rect = this.page.parentNode.getBoundingClientRect();
    this.viewportTop = rect.top;
    this.viewportBottom = rect.bottom;

    var viewportSize = rect.height;
    if (viewportSize != this.viewportSize) {
        this.viewportSize = viewportSize;
        this.__setScroll(0);
    }

    //--
    this.__positionChanged = false;
};

PageSlider.prototype.setTouchHandler = function (touchHandler) {
    //--
    this.touchHandler = touchHandler;
};

PageSlider.prototype.__onTouch = function (event) {
    //--
    var that = this;

    //--
    if (this.touchHandler) {
        this.touchHandler(event);
        event.stopPropagation();
        return;
    }

    //--
    if (this.__positionChanged) {
        this.__updatePosition();
    }        
    
    //--
    // a press that has not left its slop is still a tap: its jitter neither scrolls nor ends the hold
    if (event.etype == TouchEvent.MOVE && !this.moveEnabled
     && Math.abs(event.touches[0].pageX - this.touchPosX) <= TAP_SLOP
     && Math.abs(event.touches[0].pageY - this.touchStartY) <= TAP_SLOP) {
        event.stopPropagation();
        return;
    }
    if (this.touchHoldTimeoutID) {
        window.clearTimeout(this.touchHoldTimeoutID);
        this.touchHoldTimeoutID = null;
    }

    //--
    switch (event.etype) {
    case TouchEvent.START:
        //--
        this.touchPosX = event.touches[0].pageX;
        this.touchPosY = event.touches[0].pageY;
        this.touchStartX = this.touchPosX;
        this.touchStartY = this.touchPosY;
        //--
        // the row under the finger: the item to reorder (owners resolve a click from its target)
        this.activeIndex = Math.floor((this.touchStartY + this.scrollOffset - this.viewportTop) / this.itemSize);
        this.activeItem = this.items[this.activeIndex] || null;
        if (this.activeItem && this.columns == 1) {
            if (this.handleClass && event.target.closest && event.target.closest('.' + this.handleClass)) {
                this.__touchHold();         // the drag handle: no hold needed
            } else {
                this.touchHoldTimeoutID = window.setTimeout(function () { that.__touchHold(); }, this.holdMs);
            }
        }
        //--
        this.clickEvent = event;
        break;
    case TouchEvent.MOVE:
        //--
        this.moveEnabled = true;
        //--
        var touchPosX = event.touches[0].pageX;
        var touchPosY = event.touches[0].pageY;
        var deltaX = touchPosX - this.touchPosX;
        var deltaY = touchPosY - this.touchPosY; // current touch delta
        this.touchPosX = touchPosX;
        this.touchPosY = touchPosY;
        var offsetY = touchPosY - this.touchStartY; // total drag offset
        if (this.dragEnabled) {
            // move the current item
            this.activeItem.style.webkitTransform = 'translateY(' + offsetY + 'px)';
            // schedule drag animation if offset bigger than half the item size  
            if (this.dragTransitionEnd == null
             && Math.abs(offsetY) > (this.itemSize/2)) {
                this.__onDrag(offsetY, deltaY);
            }
        } else {
            //--
            if (!this.slideEnabled && this.onTouch) {
                if (this.onTouchEnabled || (Math.abs(deltaX) > Math.abs(deltaY))) {
                    this.onTouchEnabled = true;
                    if (this.onTouch(event, this.activeIndex)) {
                        event.stopPropagation();
                        return;
                    }
                }
            }

            this.slideEnabled = true;

            //--
            var scrollValue = Math.min(Math.max(this.scrollOffset - offsetY, 0), this.__maxScroll());
            this.page.style.webkitTransform = this.page.style.transform = 'translateY(-' + scrollValue + 'px)';
            this.scrollValue = scrollValue;
            if (this.onScroll) {
                this.onScroll(scrollValue, this.__maxScroll());
            }
        }
        break;
    case TouchEvent.END:
    case TouchEvent.CANCEL:
        //--
        var click = (event.etype == TouchEvent.END) && !this.moveEnabled && this.onClick;
        if (this.dragEnabled) {
            if (this.dragTransitionEnd) {
                this.dragTransitionEnd(null);
            }
            this.activeItem.style.webkitTransform = null;
            this.activeItem.style.opacity = null;
            if ((this.dragIndex != this.activeIndex) && this.onMove) {
                this.onMove(this.dragIndex, this.activeIndex);
            } else if (click) {
                this.onClick(this.clickEvent, this.activeIndex);   // a slow tap: lifted, never moved
            }
        } else {
            if (this.scrollValue != -1) {
                //--
                this.__setScroll(Math.min(Math.round(this.scrollValue / this.itemSize) * this.itemSize, this.__maxScroll()));
                this.scrollValue = -1;
            } else {
                //--
                if (click) {
                    this.onClick(this.clickEvent, this.activeIndex);
                }
            }
        }
        this.onTouchEnabled = false;
        this.moveEnabled = false;
        this.slideEnabled = false;
        this.dragEnabled = false;
        break;
    }
    //--
    event.stopPropagation();
};

PageSlider.prototype.__touchHold = function () {
    //--
    this.touchHoldTimeoutID = null;
    this.dragEnabled = true;
    this.activeItem.style.opacity = 0.5;
    this.dragIndex = this.activeIndex;
};

PageSlider.prototype.__onDrag = function (offsetY, deltaY) {
    //--
    var that = this;

    //--
    var startIndex = this.activeIndex;
    var itemOffset = Math.round(offsetY / this.itemSize);
    var dstIndex = startIndex + itemOffset;
    var dstItem = this.items[dstIndex];

    // check out-of-bound displacement
    if (dstIndex < 0 || dstIndex >= this.items.length) {
        return;
    }
    
    // check for autoscroll
    var autoScroll = 0;
    var itemPosY = this.activeItem.getBoundingClientRect().top;
    if (itemPosY < this.viewportTop) {
        if (deltaY >= 0) {
            return; // top edge, nothing to drag
        }
        autoScroll = -1;
    } else if ((itemPosY + this.itemSize) > this.viewportBottom) {
        if (deltaY <= 0) {
            return; // bottom edge, nothing to drag
        }
        autoScroll = 1;
    }

    // set drag direction
    var sign = 1;
    var className = this.className + "-moveup";
    if (offsetY < 0) {
        sign = -1;
        className = this.className + "-movedown";
    }

    //--        
    function transitionEndHandler (event) {
        //--
        if (that.dragTransitionEnd !== transitionEndHandler) {
            return;                     // already ended (transitionend, its webkit twin or the timeout)
        }
        dstItem.removeEventListener("webkitTransitionEnd", transitionEndHandler, false);
        dstItem.removeEventListener("transitionend", transitionEndHandler, false);
        window.clearTimeout(fallback);
        
        //--
        var items = that.items;
        
        // disable items transition and swap items position
        for (var index = startIndex; index != dstIndex; index += sign) {
            var item = items[index + sign];                
            item.style.top = index * that.itemSize + 'px';
            item.classList.remove(className);
            items[index] = item;
        }

        // update destination item
        items[dstIndex] = that.activeItem;
        that.activeIndex = dstIndex;
        that.activeItem.style.top = dstIndex * that.itemSize + 'px';
        that.touchStartY += itemOffset * that.itemSize;
        var dy = that.touchPosY - that.touchStartY;
        that.activeItem.style.webkitTransform = 'translateY(' + dy + 'px)';

        // autoscroll panel is enabled
        if (autoScroll == -1) {
            that.__autoScroll(-that.itemSize);
        } else if (autoScroll == 1) {
            that.__autoScroll(that.itemSize);
        }
        
        //--
        that.dragTransitionEnd = null;
    };
    
    // register end-of-transition event        
    dstItem.addEventListener("webkitTransitionEnd", transitionEndHandler, false);
    dstItem.addEventListener("transitionend", transitionEndHandler, false);
    this.dragTransitionEnd = transitionEndHandler;
    var fallback = window.setTimeout(function () { transitionEndHandler(null); }, TRANSITION_MS);

    // schedule transition trigger
    window.setTimeout(
        function () {
            // apply drag transition className to all following items
            var items = that.items;
            for (var index = startIndex; index != dstIndex; index += sign) {
                var item = items[index + sign];
                item.classList.add(className);
            }
        },
        0
    );
};

PageSlider.prototype.__autoScroll = function (width) {
    //--
    this.touchStartY -= width;
    var dy = this.touchPosY - this.touchStartY;
    this.activeItem.style.webkitTransform = 'translateY(' + dy + 'px)';

    //--
    this.scrollOffset += width;
    this.page.style.webkitTransform = 'translateY(-' + this.scrollOffset + 'px)';
};

export { PageSlider };
