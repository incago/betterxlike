/* Keep X's absolute offsets and total height under X's control. Divide each
   row's height between its native slots; align child cards within them.
   The number of columns follows the available timeline width. */
(() => {
  "use strict";

  const MIN_CARD_WIDTH = 360;
  const GAP = 16; // Also used for both outer gutters.
  const MAX_COLUMNS = 4;

  class VirtualGrid {
    constructor(mark, schedule) {
      this.mark = mark;
      this.schedule = schedule;
      this.styles = new Map();
      this.signatures = new WeakMap();
      this.observed = new Set();
      this.identities = new WeakMap();
      this.identityCounter = 0;
      this.resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
      this.grid = null;
      this.indices = new Map();
      this.positions = new Map();
      this.orders = new WeakMap();
      this.heights = new Map();
      this.rows = new Map();
      this.columns = 0;
      this.nextIndex = 0;
      this.tail = null;
    }

    nativeStyle(element) {
      return Array.from({ length: element.style.length }, (_, i) => element.style.item(i))
        .filter(property => !property.startsWith("--bxl-"))
        .map(property => `${property}:${element.style.getPropertyValue(property)}:${element.style.getPropertyPriority(property)}`)
        .join(";");
    }

    styleChanged(element) {
      if (!this.signatures.has(element)) return false;
      if (this.signatures.get(element) !== this.nativeStyle(element)) return true;
      return [...(this.styles.get(element) || [])].some(([property, saved]) =>
        element.style.getPropertyValue(property) !== saved.current);
    }

    set(element, property, value) {
      let saved = this.styles.get(element);
      if (!saved) this.styles.set(element, saved = new Map());
      if (!saved.has(property)) saved.set(property, {
        value: element.style.getPropertyValue(property),
        priority: element.style.getPropertyPriority(property)
      });
      saved.get(property).current = value;
      if (element.style.getPropertyValue(property) !== value) element.style.setProperty(property, value);
    }

    release(element) {
      for (const [property, saved] of this.styles.get(element) || []) {
        if (saved.value) element.style.setProperty(property, saved.value, saved.priority);
        else element.style.removeProperty(property);
      }
      this.styles.delete(element);
      this.signatures.delete(element);
      element.removeAttribute("data-bxl-card");
      element.removeAttribute("data-bxl-index");
      this.resize?.unobserve(element);
      this.observed.delete(element);
    }

    suspend() {
      this.resize?.disconnect();
      this.observed.clear();
    }

    clear() {
      if (this.grid) this.orders.set(this.grid, { indices: this.indices, nextIndex: this.nextIndex });
      this.suspend();
      for (const element of [...this.styles.keys()]) this.release(element);
      this.grid?.removeAttribute("data-bxl-layout");
      this.tail?.remove();
      this.tail = null;
      this.grid = null;
      this.indices = new Map();
      this.positions.clear();
      this.heights.clear();
      this.rows.clear();
      this.columns = 0;
      this.nextIndex = 0;
    }

    forget() {
      this.clear();
      this.orders = new WeakMap();
    }

    key(article, occurrences) {
      const timestamp = article.querySelector('a[href*="/status/"] time');
      const link = timestamp?.closest("a") || article.querySelector('a[href*="/status/"]');
      const id = link?.getAttribute("href")?.match(/\/status\/(\d+)/)?.[1];
      if (id) {
        // X can render a pinned post again in its original thread. Separate
        // the two even when only one is mounted, without matching localized text.
        const context = article.querySelector('[data-testid="socialContext"]');
        const key = context ? `context:${id}` : `tweet:${id}`;
        // Even identical copies in one window must never share a slot or height.
        const count = occurrences.get(key) || 0;
        occurrences.set(key, count + 1);
        return count ? `${key}:${count}` : key;
      }
      if (!this.identities.has(article)) this.identities.set(article, `node:${++this.identityCounter}`);
      return this.identities.get(article);
    }

    observe(element) {
      if (!this.observed.has(element)) {
        this.resize?.observe(element);
        this.observed.add(element);
      }
    }

    shiftIndices(start, amount) {
      // Only structural insertions scan the history. Ordinary scroll/resize
      // updates look up the few cached peers of each affected row directly.
      for (const [key, index] of this.indices) {
        if (index >= start) this.indices.set(key, index + amount);
      }
      this.positions = new Map([...this.indices].map(([key, index]) => [index, key]));
      this.nextIndex += amount;
      this.columns = 0;
    }

    order(tweets) {
      const known = tweets.filter(record => this.indices.has(record.key));
      const slots = known.map(record => this.indices.get(record.key));
      if (slots.some((slot, index) => index && slot < slots[index - 1])) {
        // A same-parent reorder changes visible identities without discarding
        // the order of cached posts that are currently unmounted.
        slots.sort((a, b) => a - b);
        known.forEach((record, index) => {
          this.indices.set(record.key, slots[index]);
          this.positions.set(slots[index], record.key);
        });
        this.columns = 0;
      }
      let previous;
      for (let i = 0; i < tweets.length;) {
        if (this.indices.has(tweets[i].key)) {
          previous = this.indices.get(tweets[i++].key);
          continue;
        }
        let end = i + 1;
        while (end < tweets.length && !this.indices.has(tweets[end].key)) end++;
        const count = end - i;
        let start = previous !== undefined ? previous + 1 :
          end < tweets.length ? this.indices.get(tweets[end].key) - count : this.nextIndex;
        if (start < 0) {
          this.shiftIndices(0, -start);
          start = 0;
        } else if (Array.from({ length: count }, (_, offset) => start + offset)
          .some(index => this.positions.has(index))) {
          this.shiftIndices(start, count);
        }
        for (; i < end; i++) {
          this.indices.set(tweets[i].key, start);
          this.positions.set(start, tweets[i].key);
          previous = start++;
        }
        this.nextIndex = Math.max(this.nextIndex, start);
      }
      this.compact(tweets);
    }

    compact(tweets) {
      if (tweets.length < 2) return;
      const start = this.indices.get(tweets[0].key);
      const end = this.indices.get(tweets[tweets.length - 1].key);
      const removed = end - start + 1 - tweets.length;
      if (removed <= 0) return;
      // X mounts a contiguous window. Missing identities *inside* that window
      // were removed/replaced (for example a refreshed ad), not scrolled away.
      // Retaining their slots leaves holes in rows and gives adjacent native
      // cells incompatible slot heights/rises. Keep history outside the window.
      const mounted = new Set(tweets.map(record => record.key));
      for (const [key, index] of this.indices) {
        if (index >= start && index <= end && !mounted.has(key)) {
          this.indices.delete(key);
          this.heights.delete(key);
        } else if (index > end) this.indices.set(key, index - removed);
      }
      tweets.forEach((record, index) => this.indices.set(record.key, start + index));
      this.positions = new Map([...this.indices].map(([key, index]) => [index, key]));
      this.nextIndex -= removed;
      this.columns = 0;
    }

    atNativeStart(cell) {
      if (!cell) return false;
      const transform = cell.style.transform;
      // Only use an explicit X-owned offset. Newly mounted cells may not have
      // been positioned yet, and an unpositioned cell is not a refresh signal.
      if (!transform && !cell.style.top) return false;
      let y = 0;
      if (transform && transform !== "none") {
        if (typeof DOMMatrixReadOnly === "function") {
          try { y = new DOMMatrixReadOnly(transform).m42; } catch { return false; }
        } else {
          const translated = transform.match(/^translateY\(([-\d.]+)px\)$/) ||
            transform.match(/^translate3d\([^,]+,\s*([-\d.]+)px,/);
          if (!translated) return false;
          y = Number(translated[1]);
        }
      }
      return Math.abs(y + (parseFloat(cell.style.top) || 0)) < 1;
    }

    update(grid) {
      if (grid !== this.grid) {
        this.clear();
        this.grid = grid;
        const saved = grid && this.orders.get(grid);
        if (saved) {
          this.indices = saved.indices;
          this.nextIndex = saved.nextIndex;
          this.positions = new Map([...this.indices].map(([key, index]) => [index, key]));
        }
      }
      if (!grid) return;
      const cells = [...grid.children].filter(cell => cell.hasAttribute("data-bxl-cell"));
      const virtual = cells.some(cell => cell.style.position === "absolute" ||
        /translate(?:Y|3d)?\(/.test(cell.style.transform) ||
        getComputedStyle(cell).position === "absolute");
      this.mark(grid, "data-bxl-layout", virtual ? "virtual" : "flow");
      const occurrences = new Map();
      const records = cells.map(cell => {
        const article = cell.querySelector('article[data-testid="tweet"]');
        const card = article ? [...cell.children].find(child => child === article || child.contains(article)) : cell.firstElementChild;
        if (card) this.mark(card, "data-bxl-card");
        return { cell, article, card, key: article ? this.key(article, occurrences) : null };
      });
      const current = new Set([grid, ...cells, ...records.map(record => record.card).filter(Boolean)]);
      if (this.tail) current.add(this.tail);
      for (const element of [...this.styles.keys()]) if (!current.has(element)) this.release(element);
      for (const element of [...this.observed]) {
        if (!current.has(element)) {
          this.resize?.unobserve(element);
          this.observed.delete(element);
        }
      }
      this.observe(grid);
      for (const { card } of records) if (card) this.observe(card);
      const width = grid.getBoundingClientRect().width || (MAX_COLUMNS * (MIN_CARD_WIDTH + GAP) + GAP);
      const columns = Math.max(1, Math.min(MAX_COLUMNS, Math.floor((width - GAP) / (MIN_CARD_WIDTH + GAP))));

      if (!virtual) {
        for (const element of [...this.styles.keys()]) if (element !== grid) this.release(element);
        this.tail?.remove(); this.tail = null;
        this.set(grid, "--bxl-columns", String(columns));
        this.signatures.set(grid, this.nativeStyle(grid));
        return;
      }

      this.set(grid, "--bxl-columns", String(columns));
      const cardWidth = Math.max(1, (width - GAP * (columns + 1)) / columns);
      const tweets = records.filter(record => record.article);
      const first = tweets[0];
      const anchor = tweets.find(record => this.indices.has(record.key));
      if (first && this.indices.size && this.atNativeStart(records[0]?.cell) &&
        (!anchor || this.indices.get(anchor.key) > 0)) {
        // X can replace/crop the home timeline without changing its parent or
        // URL. A native origin with no old head means the old order is obsolete.
        this.indices = new Map();
        this.positions.clear();
        this.heights.clear();
        this.rows.clear();
        this.columns = 0;
        this.nextIndex = 0;
      }
      this.order(tweets);
      const dirtyRows = new Set();
      for (const record of records) {
        if (!record.article) {
          this.set(record.cell, "--bxl-width", `${width - 32}px`);
          this.set(record.cell, "--bxl-left", `${GAP}px`);
          continue;
        }
        record.index = this.indices.get(record.key);
        record.column = ((record.index % columns) + columns) % columns;
        record.row = Math.floor(record.index / columns);
        this.mark(record.cell, "data-bxl-index", String(record.index));
        this.set(record.cell, "--bxl-width", `${cardWidth}px`);
        this.set(record.cell, "--bxl-left", `${GAP + record.column * (cardWidth + GAP)}px`);
      }
      // Read the natural card height after assigning its column width. The card
      // never gets a fixed height, so late images/video/text can resize it.
      for (const record of tweets) {
        const height = record.card?.getBoundingClientRect().height || record.card?.scrollHeight || 320;
        if (this.heights.get(record.key) !== height) dirtyRows.add(record.row);
        this.heights.set(record.key, height);
      }
      // Include cached peers that are currently unmounted, while allowing a row
      // to shrink again when media collapses or its visible cards become shorter.
      if (this.columns !== columns) {
        this.rows.clear();
        for (const [key, index] of this.indices) {
          const height = this.heights.get(key);
          if (height) {
            const row = Math.floor(index / columns);
            this.rows.set(row, Math.max(this.rows.get(row) || 0, height));
          }
        }
        this.columns = columns;
      } else for (const row of dirtyRows) {
        let height = 0;
        for (let column = 0; column < columns; column++) {
          const key = this.positions.get(row * columns + column);
          height = Math.max(height, this.heights.get(key) || 0);
        }
        this.rows.set(row, height);
      }
      // X can remount cells with cached Y offsets and publish new offsets later
      // than our ResizeObserver update. Align against the actual mounted slots,
      // rather than assuming their native offsets already sum to the new sizes.
      // Read all rectangles before writing slot heights to avoid mixed geometry.
      for (const record of records) record.rect = record.cell.getBoundingClientRect();
      let expectedTop = records[0]?.rect.top || 0;
      const slotHeight = record => Math.ceil(((this.rows.get(record.row) || 320) + 16) / columns);
      // A mounted window can begin with feedback partway through a cached row.
      let pending = first?.column ? (columns - first.column) * slotHeight(first) : 0;
      let deferredHeight = 0;
      for (const record of records) {
        const correction = record.rect.width > 0 ? expectedTop - record.rect.top : 0;
        if (record.article) {
          const slot = slotHeight(record);
          this.set(record.cell, "--bxl-slot-height", `${slot}px`);
          this.set(record.card, "--bxl-rise", `${correction - record.column * slot - deferredHeight}px`);
          expectedTop += slot;
          pending = (columns - 1 - record.column) * slot;
          if (!pending) deferredHeight = 0;
        } else {
          // Full-width feedback belongs below the entire row. Its native height
          // advances later rows, but must not push down peers in this one.
          if (pending) deferredHeight += record.rect.height;
          if (record.card) this.set(record.card, "--bxl-rise", `${correction + pending}px`);
          expectedTop += record.rect.height;
        }
        this.signatures.set(record.cell, this.nativeStyle(record.cell));
        if (record.card) this.signatures.set(record.card, this.nativeStyle(record.card));
      }
      // Complete the last partial row outside the React-owned virtual list. This
      // avoids a second vertical scrollbar when a card overflows its short slot.
      if (!this.tail || this.tail.parentElement !== grid.parentElement) {
        this.tail?.remove();
        this.tail = document.createElement("div");
        this.tail.setAttribute("data-bxl-tail", "");
        this.tail.setAttribute("aria-hidden", "true");
        grid.after(this.tail);
      }
      this.set(this.tail, "--bxl-tail-height", `${pending}px`);
      this.signatures.set(grid, this.nativeStyle(grid));
    }
  }
  globalThis.BxlVirtualGrid = VirtualGrid;
})();
