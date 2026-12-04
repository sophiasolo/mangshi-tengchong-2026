/* 真实路线图：Leaflet + 高德底图 + OSRM 车道级几何（数据在 trip-data.json 的 realMap 里） */
(function () {
  "use strict";

  const AMAP_ROAD = "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}";
  const AMAP_SAT = "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}";
  const OSM = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

  const state = { data: null, map: null, layer: null, view: "all", showStops: true, base: "road", baseLayer: null, stopMarkers: [] };

  const $ = (sel) => document.querySelector(sel);

  function navTime(min) {
    // 已经是高德路线规划的时长，不再做任何换算，直接显示
    return Math.round(min);
  }

  function humanMin(min) {
    const m = navTime(min);
    const h = Math.floor(m / 60);
    const r = m % 60;
    return h ? `${h} 小时${r ? ` ${r} 分` : ""}` : `${m} 分`;
  }

  function esc(text) {
    return String(text == null ? "" : text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function amapUrl(lat, lng, name) {
    return `https://uri.amap.com/marker?position=${lng},${lat}&name=${encodeURIComponent(name || "地点")}&src=travel-plan&coordinate=gaode&callnative=1`;
  }

  function baseLayerFor(kind) {
    if (kind === "sat") return L.tileLayer(AMAP_SAT, { subdomains: "1234", maxZoom: 18, minZoom: 5, attribution: "高德卫星" });
    if (kind === "osm") return L.tileLayer(OSM, { maxZoom: 19, minZoom: 4, attribution: "© OpenStreetMap" });
    return L.tileLayer(AMAP_ROAD, { subdomains: "1234", maxZoom: 18, minZoom: 5, attribution: "高德地图" });
  }

  function pin(className, text, size, dy) {
    const shift = dy || 0;
    return L.divIcon({
      className: "rm-pin-wrap",
      html: `<span class="rm-pin ${className}" style="width:${size}px;height:${size}px;line-height:${size}px">${text}</span>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2 + shift],
      popupAnchor: [0, -size / 2 - shift]
    });
  }

  // 两点距离（km），用来判断会不会叠在一起
  function distKm(a, b) {
    const R = 6371, rad = Math.PI / 180;
    const dLat = (b[0] - a[0]) * rad, dLng = (b[1] - a[1]) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function clearLayer() {
    if (state.layer) {
      state.layer.remove();
      state.layer = null;
    }
    state.stopMarkers = [];
  }

  // 城内点太密：只有放大到街区级（z>=12）才显示沿路可选点
  function syncStopVisibility() {
    if (!state.map) return;
    const show = state.showStops && state.view !== "all" && state.map.getZoom() >= 12;
    state.stopMarkers.forEach((entry) => {
      const has = entry.group.hasLayer(entry.marker);
      if (show && !has) entry.group.addLayer(entry.marker);
      if (!show && has) entry.group.removeLayer(entry.marker);
    });
  }

  function dayById(day) {
    return (state.data?.days || []).find((entry) => entry.day === day);
  }

  function boundsOf(dayData) {
    const pts = [];
    dayData.forEach((d) => {
      d.line.forEach((p) => pts.push([p[1], p[0]]));
      d.anchors.forEach((a) => pts.push([a.lat, a.lng]));
      if (state.showStops) d.stops.forEach((s) => pts.push([s.lat, s.lng]));
    });
    return pts.length ? L.latLngBounds(pts) : null;
  }

  function popupFor(kind, item) {
    const head = `<b>${esc(item.name)}</b>`;
    const meta = kind === "anchor"
      ? `${item.time ? `${esc(item.time)} · ` : ""}${esc(item.type || "")}`
      : `沿路可选 ${item.no ? "第 " + item.no + " 站" : ""}${item.group === "detour" ? " · 需绕行" : ""}`;
    return `<div class="rm-pop">${head}<div class="rm-pop__meta">${meta}</div>
      <a href="${amapUrl(item.lat, item.lng, item.name)}" target="_blank" rel="noopener">高德导航 ↗</a></div>`;
  }

  function renderAll() {
    clearLayer();
    const group = L.layerGroup();
    (state.data.days || []).forEach((d) => {
      if (!d.line.length) return;
      L.polyline(d.line.map((p) => [p[1], p[0]]), {
        color: d.color || "#287b90",
        weight: 4,
        opacity: 0.85,
        lineJoin: "round",
        dashArray: null
      }).bindTooltip(`D${d.day} · ${d.km} km`, { sticky: true }).addTo(group);
    });
    // 全程只标住宿/机场，避免糊成一片
    const seen = new Set();
    (state.data.days || []).forEach((d) => {
      d.anchors.filter((a) => a.icon === "hotel" || a.icon === "airport").forEach((a) => {
        const key = a.name;
        if (seen.has(key)) return;
        seen.add(key);
        L.marker([a.lat, a.lng], { icon: pin("rm-pin--base", a.icon === "airport" ? "✈" : "宿", 24), title: a.name })
          .bindPopup(popupFor("anchor", a)).addTo(group);
      });
    });
    group.addTo(state.map);
    state.layer = group;
    const b = boundsOf(state.data.days);
    if (b) state.map.fitBounds(b, { padding: [28, 28] });
  }

  function renderDay(dayNumber) {
    const d = dayById(dayNumber);
    if (!d) return;
    clearLayer();
    const group = L.layerGroup();
    if (d.line.length) {
      const shadow = L.polyline(d.line.map((p) => [p[1], p[0]]), { color: "#ffffff", weight: 9, opacity: 0.9, lineCap: "round" });
      const line = L.polyline(d.line.map((p) => [p[1], p[0]]), { color: d.color || "#287b90", weight: 5, opacity: 0.95, lineCap: "round" });
      shadow.addTo(group);
      line.addTo(group);
    }
    let prev = null;
    d.anchors.forEach((a, i) => {
      let dy = 0;
      if (prev && distKm(prev, [a.lat, a.lng]) < 0.09) dy = i % 2 ? -11 : 11;
      prev = [a.lat, a.lng];
      L.marker([a.lat, a.lng], { icon: pin("rm-pin--main", String(i + 1), 22, dy), title: a.name })
        .bindPopup(popupFor("anchor", a)).addTo(group);
    });
    if (state.showStops) {
      d.stops.forEach((s) => {
        const marker = L.marker([s.lat, s.lng], {
          icon: pin(`rm-pin--stop${s.group === "detour" ? " is-detour" : ""}`, String(s.no), 18, (s.no % 2 ? -8 : 8)),
          title: s.name
        }).bindPopup(popupFor("stop", s));
        state.stopMarkers.push({ marker, group });
      });
    }
    group.addTo(state.map);
    state.layer = group;
    const b = boundsOf([d]);
    if (b) state.map.fitBounds(b, { padding: [22, 22], maxZoom: 15 });
    syncStopVisibility();
  }

  function renderStats() {
    const host = $("#realmap-stats");
    if (!host) return;
    if (state.view === "all") {
      const days = state.data.days || [];
      const km = days.reduce((n, d) => n + d.km, 0);
      const min = days.reduce((n, d) => n + d.min, 0);
      host.innerHTML = `
        <div class="rm-stat"><span>全程</span><b>${km.toFixed(0)} km</b></div>
        <div class="rm-stat"><span>车上时间</span><b>约 ${humanMin(min)}</b></div>
        <div class="rm-stat"><span>天数</span><b>${days.length} 天</b></div>
        <p class="rm-hint">点上面的日期，只看那一天怎么走。</p>`;
      return;
    }
    const d = dayById(state.view);
    if (!d) return;
    host.innerHTML = `
      <div class="rm-stat"><span>D${d.day} 车程</span><b>${d.km} km</b></div>
      <div class="rm-stat"><span>开车时间</span><b>约 ${d.line.length ? humanMin(d.min) : "无长途"}</b></div>
      <div class="rm-stat"><span>停靠</span><b>${d.anchors.length} 处${d.stops.length ? ` + 可选 ${d.stops.length}` : ""}</b></div>
      <p class="rm-hint">${esc(d.title || "")}</p>`;
  }

  function renderChips() {
    const host = $("#realmap-chips");
    if (!host) return;
    const items = [{ key: "all", label: "全程" }].concat((state.data.days || []).map((d) => ({
      key: d.day,
      label: `D${d.day}`,
      sub: d.km ? `${d.km.toFixed(0)}km` : "徒步",
      color: d.color
    })));
    host.innerHTML = items.map((item) => `
      <button type="button" class="rm-chip${String(state.view) === String(item.key) ? " is-active" : ""}"
        data-rm-day="${item.key}" aria-pressed="${String(state.view) === String(item.key)}">
        ${item.color ? `<i class="rm-chip__dot" style="background:${esc(item.color)}"></i>` : ""}${esc(item.label)}${item.sub ? `<em>${esc(item.sub)}</em>` : ""}
      </button>`).join("");
    host.onclick = (event) => {
      const button = event.target.closest("[data-rm-day]");
      if (!button) return;
      const key = button.dataset.rmDay;
      state.view = key === "all" ? "all" : Number(key);
      renderChips();
      renderStats();
      if (state.view === "all") renderAll(); else renderDay(state.view);
      state.map.invalidateSize();
    };
  }

  function renderBasemaps() {
    const host = $("#realmap-basemaps");
    if (!host) return;
    const items = [{ key: "road", label: "高德路网" }, { key: "sat", label: "卫星" }, { key: "osm", label: "简洁" }];
    host.innerHTML = items.map((item) => `
      <button type="button" class="rm-base${state.base === item.key ? " is-active" : ""}" data-rm-base="${item.key}">${item.label}</button>`).join("");
    host.onclick = (event) => {
      const button = event.target.closest("[data-rm-base]");
      if (!button) return;
      state.base = button.dataset.rmBase;
      if (state.baseLayer) state.baseLayer.remove();
      state.baseLayer = baseLayerFor(state.base).addTo(state.map);
      state.baseLayer.bringToBack();
      renderBasemaps();
    };
  }

  function renderLegend() {
    const host = $("#realmap-legend");
    if (!host) return;
    host.innerHTML = `
      <span class="rm-legend"><i class="rm-dot rm-dot--main"></i>必经停靠（序号＝顺序）</span>
      <span class="rm-legend"><i class="rm-dot rm-dot--stop"></i>沿路可选点</span>
      <span class="rm-legend"><i class="rm-dot rm-dot--detour"></i>需绕行的点</span>
      <span class="rm-hint">沿路可选点放大到街区级才显示，避免城内叠成一团。</span>`;
  }

  function init(realMap) {
    const host = $("#realmap-canvas");
    const section = $("#realmap");
    if (!host || !section || !realMap || !realMap.days || !realMap.days.length || typeof L === "undefined") {
      if (section) section.hidden = true;
      return;
    }
    state.data = realMap;
    window.__rmState = state;   // 自验用
    section.hidden = false;
    const label = $("#realmap-label");
    if (label) label.textContent = `${realMap.days.length} DAYS · 车道级`;

    state.map = L.map(host, {
      zoomControl: true,
      scrollWheelZoom: false,
      attributionControl: true,
      preferCanvas: true
    });
    state.baseLayer = baseLayerFor(state.base).addTo(state.map);
    state.map.attributionControl.setPrefix("");

    // 触摸/鼠标滚轮：点一下地图才启用滚轮缩放，避免刷页面时被地图吃掉滚动
    state.map.on("click", () => state.map.scrollWheelZoom.enable());
    state.map.on("mouseout", () => state.map.scrollWheelZoom.disable());
    state.map.on("zoomend", syncStopVisibility);

    renderChips();
    renderBasemaps();
    renderLegend();
    renderStats();
    renderAll();

    const toggle = $("#realmap-show-stops");
    if (toggle) {
      toggle.checked = state.showStops;
      toggle.onchange = () => {
        state.showStops = toggle.checked;
        if (state.view === "all") renderAll(); else renderDay(state.view);
      };
    }

    // 区块高度变化（旋转屏/窗口缩放）时重算
    const resize = () => state.map && state.map.invalidateSize();
    window.addEventListener("resize", resize);
    window.addEventListener("orientationchange", () => setTimeout(resize, 260));
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(resize).observe(host);
    setTimeout(resize, 60);
  }

  document.addEventListener("travel-data-ready", (event) => {
    init(event.detail?.realMap);
  });

  // 直达 #realmap 时等数据就绪再滚
  document.addEventListener("DOMContentLoaded", () => {
    const data = window.TRAVEL_PLAN_DATA;
    if (data?.realMap) init(data.realMap);
  });
})();
