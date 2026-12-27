function isMobileDevice() {
	return /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
		(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function requestTourImage(url, { fetchPriority = "high", signal, image = new Image() } = {}) {
	return new Promise((resolve, reject) => {
		const finish = (error) => {
			clearTimeout(timeout);
			signal?.removeEventListener("abort", abort);
			image.onload = image.onerror = null;
			if (error) {
				image.removeAttribute("src");
				reject(error);
			} else {
				resolve(image);
			}
		};
		const abort = () => finish(new DOMException("Image request superseded", "AbortError"));
		const timeout = setTimeout(() => finish(new Error("Image request timed out")), 30000);
		if (signal?.aborted) return abort();
		signal?.addEventListener("abort", abort, { once: true });
		image.crossOrigin = "anonymous";
		image.fetchPriority = fetchPriority;
		image.onload = async () => {
			try {
				if (image.decode) await image.decode();
				if (image.onload) finish();
			} catch (error) {
				if (image.onload) finish(error);
			}
		};
		image.onerror = () => finish(new Error("Image could not load"));
		image.src = url;
	});
}

class PanoramaLoader {
	constructor(scenes, getUrls, mark) {
		this.scenes = new Map(scenes.map((scene) => [String(scene.tour_v2_premise_id), { scene, status: "idle" }]));
		this.images = new Map();
		this.getUrls = getUrls;
		this.mark = mark;
		this.active = 0;
		this.priorities = { critical: 0, user: 1, preload: 2 };
	}

	getState(sceneId) {
		return this.scenes.get(String(sceneId));
	}

	loadScene(sceneId, { priority = "user" } = {}) {
		const record = this.getState(sceneId);
		if (!record) return Promise.reject(new Error("Unknown panorama"));
		const urls = this.getUrls(record.scene);
		if (record.status === "loading") {
			const task = this.images.get(record.url);
			if (task) this.prioritize(task, this.priorities[priority]);
			record.priority = Math.min(record.priority, this.priorities[priority]);
			this.pump();
			return record.promise;
		}
		record.status = "loading";
		record.error = null;
		record.priority = this.priorities[priority];
		record.promise = this.loadRecord(record, urls);
		return record.promise;
	}

	async loadRecord(record, urls) {
		const sceneId = String(record.scene.tour_v2_premise_id);
		try {
			for (const [index, url] of urls.entries()) {
				record.url = url;
				try {
					const image = await this.loadImage(url, record.priority, sceneId);
					record.status = record.status === "ready" ? "ready" : "decoded";
					record.lastUsedAt = performance.now();
					return { image, url };
				} catch (error) {
					if (error.name === "AbortError" || index === urls.length - 1) throw error;
				}
			}
			throw new Error("Missing panorama URL");
		} catch (error) {
			record.status = error.name === "AbortError" ? "idle" : "error";
			record.error = error.name === "AbortError" ? null : error;
			throw error;
		} finally {
			record.promise = null;
		}
	}

	loadImage(url, priority, sceneId) {
		const existing = this.images.get(url);
		if (existing) {
			this.prioritize(existing, priority);
			this.pump();
			return existing.promise;
		}
		const task = { url, priority, sceneId, status: "queued" };
		task.promise = new Promise((resolve, reject) => Object.assign(task, { resolve, reject }));
		this.images.set(url, task);
		this.pump();
		return task.promise;
	}

	prioritize(task, priority) {
		task.discard = false;
		task.priority = Math.min(task.priority, priority);
		if (task.image && task.priority < 2) task.image.fetchPriority = "high";
	}

	pump() {
		while (this.active < 2) {
			const task = [...this.images.values()]
				.filter((item) => item.status === "queued" && (item.priority < 2 || this.active === 0))
				.sort((a, b) => a.priority - b.priority)[0];
			if (!task) return;
			task.status = "loading";
			this.active++;
			this.requestImage(task).then(
				(image) => {
					if (task.discard) {
						this.images.delete(task.url);
						task.reject(new DOMException("Panorama superseded", "AbortError"));
					} else {
						task.status = "decoded";
						task.resolve(image);
					}
				},
				(error) => {
					this.images.delete(task.url);
					this.mark("image-error", task.sceneId, { active: this.active });
					task.reject(task.discard ? new DOMException("Panorama superseded", "AbortError") : error);
				},
			).finally(() => {
				this.active--;
				this.pump();
			});
		}
	}

	async requestImage(task) {
		this.mark("image-request", task.sceneId, { active: this.active });
		task.image = new Image();
		const image = await requestTourImage(task.url, { fetchPriority: task.priority < 2 ? "high" : "low", image: task.image });
		delete task.image;
		this.mark("image-decoded", task.sceneId, { active: this.active });
		return image;
	}

	cancelObsoleteTasks(preserveSceneIds) {
		const urls = new Set(preserveSceneIds.flatMap((id) => {
			const record = this.getState(id);
			return record ? this.getUrls(record.scene) : [];
		}));
		for (const [url, task] of this.images) {
			if (urls.has(url)) continue;
			if (task.status === "queued") {
				this.images.delete(url);
				task.reject(new DOMException("Panorama superseded", "AbortError"));
			} else if (task.status === "loading") {
				task.discard = true;
			}
		}
	}

	releaseUnused(preserveSceneIds) {
		const keep = new Set(preserveSceneIds.map(String));
		const urls = new Set();
		for (const [id, record] of this.scenes) {
			if (keep.has(id)) {
				if (record.url) urls.add(record.url);
			} else if (record.status === "decoded" || record.status === "ready") {
				record.status = "idle";
			}
		}
		for (const [url, task] of this.images) {
			if (task.status === "decoded" && !urls.has(url)) this.images.delete(url);
		}
	}
}

class SmartoTourAssets {
	constructor() {}

	/**
	 * @param {string} hex - The 6-character hex color (e.g., "#FF0000")
	 * @param {number} opacity - Opacity from 0 to 1 (e.g., 0.5)
	 * @returns {string} - 8-character hex color (e.g., "#FF000080")
	 */
	addOpacityToHex(hex, opacity) {
		const alpha = Math.round(opacity * 255);
		const hexAlpha = alpha.toString(16).toUpperCase().padStart(2, "0");
		return hex + hexAlpha;
	}

	sleep(ms) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	get $scene() {
		return this.$container.querySelector("a-scene");
	}

	get $camera() {
		return this.$container.querySelector("a-camera");
	}

	get $title() {
		return this.$container.querySelector(`[${this.TITLE_ATTRIBUTE}]`);
	}

	get $hotspots() {
		return document.querySelectorAll(".collidable");
	}

	get $videoSphere() {
		return this.$container.querySelector("a-videosphere");
	}

	get $assets() {
		return this.$container.querySelector("a-assets");
	}

	get vrTextureGroupItemsCoords() {
		return [
			{ x: 0, y: 0 },
			{ x: 0, y: 2 },
			{ x: 0, y: -2 },
			{ x: 2, y: 0 },
			{ x: -2, y: 0 },
			{ x: 2, y: 2 },
			{ x: 2, y: -2 },
			{ x: -2, y: 2 },
			{ x: -2, y: -2 },
			{ x: 4, y: 0 },
			{ x: 0, y: 4 },
			{ x: -4, y: 0 },
		];
	}

	getNavButtons() {
		return `
            <div class="s3d-smarto-tours__navbar">
                ${this.data.map((el) => `<button class="ButtonIconLeft" type="button" data-aframe-src="#${el.tour_v2_premise_id}"><span>${el.tour_v2_premise_title}</span></button>`).join("")}
            </div>
        `;
	}

	getCamera() {
		return `
            <a-entity id="rig" position="0 0 0">
                <a-camera 
                    id="cam"
                    wasd-controls-enabled="false"
                    look-controls="reverseMouseDrag: true; magicWindowTrackingEnabled: false;"
                    cursor__mouse="rayOrigin: mouse;"
                    raycaster="objects: .collidable, .collidable-texture-group, [html-projector];">
                </a-camera>
            </a-entity>
        `;
	}
	getFlatGenplan(flat_plan_data = [], tourData, flat_level_photos = {}, flat_plan = "") {
		if (!Object.values(flat_level_photos).some((photo) => photo?.url)) return "";

		return `
            <div class="flat-plan" data-smarto-tours-flatplan>
                <span class="flat-plan-status" data-flat-plan-status role="status" hidden></span>
                    ${flat_plan
						.map((data, index) => {
							const { xPercent, yPercent, scene, id, currentSceneId, pointOfView } = data;
							const sceneForThisLink = tourData.find((tour) => tour.tour_v2_premise_id == currentSceneId);

							if (!sceneForThisLink) return "";
							return `
                            <div class="flat-plan-pin" 
                                data-angle="${pointOfView}" style="left: ${xPercent}%; top: ${yPercent}%" 
                                data-key="${scene}" 
                                data-aframe-src="#${sceneForThisLink.tour_v2_premise_id}" 
                                data-preview-pin-level="${sceneForThisLink.tour_v2_premise_level}"
                                data-pin-id="${currentSceneId}"
                                data-flat-plan-pin-index="${index}"
                            >
                                <svg width="162" height="162" viewBox="0 0 162 162" fill="none" xmlns="http://www.w3.org/2000/svg">
                                    <path d="M80.6672 86.2653C80.2723 86.6675 79.6231 86.6641 79.2325 86.2577L4.75562 8.76597C4.59064 8.59431 4.49926 8.3638 4.61637 8.15651C5.51455 6.56672 13.3208 9.04815e-10 81 7.47478e-09C136.657 1.28776e-08 152.49 6.04455 156.086 7.93914C156.6 8.20971 156.654 8.85243 156.247 9.26668L80.6672 86.2653Z" fill="var(--color-brand-800, #fff)" fill-opacity="0.55"/>
                                    <path d="M81 0.5C136.648 0.500001 152.374 6.54861 155.854 8.38184C155.962 8.43892 156.006 8.52088 156.015 8.60352C156.024 8.69259 155.994 8.81009 155.891 8.91602L80.3105 85.915C80.1131 86.1162 79.7881 86.1143 79.5928 85.9111L5.11621 8.41992L5.07422 8.36719C5.24928 8.086 5.82065 7.45426 7.61328 6.66895C9.47796 5.85207 12.61 4.89126 17.8516 3.97461C28.3331 2.14159 47.1709 0.5 81 0.5Z" stroke="#fff" stroke-opacity="0.7"/>
                                </svg>
                            </div>    
                        `;
						})
						.join("")}
            </div>
        `;
	}
	getLayout({ uniqueByLevel }) {
		return `
            <div class="s3d-smarto-tours__menu">
                ${
					this.connectedTours
						? `
                    <div class="s3d-smarto-tours__nav-button" data-connected-tours-nav title="${this.i18n.t("SmartoTours.menu")}">
                        <!--<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                            <path d="M19.7471 15.7528L19.7471 16.7528L4.25195 16.7528L4.25195 15.7528L19.7471 15.7528ZM19.7471 11.4999L19.7471 12.4999L4.25195 12.4999L4.25195 11.4999L19.7471 11.4999ZM13.5352 7.24695L13.5352 8.24695L4.25195 8.24695L4.25195 7.24695L13.5352 7.24695Z" fill="#EB5757"/>
                        </svg>-->
                        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 1000 1000"><defs><style>.cls-1{fill:none;stroke:#020202;stroke-linecap:round;stroke-miterlimit:10;stroke-width:22px;}</style></defs><path class="cls-1" d="M584.77,365.58H687.48c73.93,0,134.42,60.49,134.42,134.42A134.83,134.83,0,0,1,687.48,634.42H584.77"/><path class="cls-1" d="M415.23,634.42H312.52c-73.93,0-134.42-60.49-134.42-134.42A134.83,134.83,0,0,1,312.52,365.58H415.23"/><line class="cls-1" x1="351.1" x2="648.9" y1="500" y2="500"/>
                        </svg>
                    </div>
                `
						: ""
				}
                <div class="s3d-smarto-tours__nav-button s3d-smarto-tours__audio-toggle" data-smarto-tours-audio-toggle title="Звук" style="display:none">
                    <svg class="s3d-smarto-tours__audio-icon--on" width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M11 5L6 9H2V15H6L11 19V5Z" stroke="#09244B" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                        <path d="M15.54 8.46C16.4774 9.39764 17.004 10.6692 17.004 11.995C17.004 13.3208 16.4774 14.5924 15.54 15.53" stroke="#09244B" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                        <path d="M19.07 4.93C20.9447 6.80528 21.9979 9.34836 21.9979 12C21.9979 14.6516 20.9447 17.1947 19.07 19.07" stroke="#09244B" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                    <svg class="s3d-smarto-tours__audio-icon--off" width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style="display:none">
                        <path d="M11 5L6 9H2V15H6L11 19V5Z" stroke="#09244B" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                        <line x1="23" y1="9" x2="17" y2="15" stroke="#09244B" stroke-width="1.5" stroke-linecap="round"/>
                        <line x1="17" y1="9" x2="23" y2="15" stroke="#09244B" stroke-width="1.5" stroke-linecap="round"/>
                    </svg>
                </div>
                <div class="s3d-smarto-tours__nav-button s3d-smarto-tours__textures-toggle" title="Варіанти">
                    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="24px" height="24px" viewBox="0 0 24 24" version="1.1">
                            <g transform="translate(-1200.000000, 0.000000)">
                                <g id="settings_2_line" transform="translate(1200.000000, 0.000000)">
                                    <path d="M18,4 C18,3.44772 17.5523,3 17,3 C16.4477,3 16,3.44772 16,4 L16,5 L4,5 C3.44772,5 3,5.44772 3,6 C3,6.55228 3.44772,7 4,7 L16,7 L16,8 C16,8.55228 16.4477,9 17,9 C17.5523,9 18,8.55228 18,8 L18,7 L20,7 C20.5523,7 21,6.55228 21,6 C21,5.44772 20.5523,5 20,5 L18,5 L18,4 Z M4,11 C3.44772,11 3,11.4477 3,12 C3,12.5523 3.44772,13 4,13 L6,13 L6,14 C6,14.5523 6.44772,15 7,15 C7.55228,15 8,14.5523 8,14 L8,13 L20,13 C20.5523,13 21,12.5523 21,12 C21,11.4477 20.5523,11 20,11 L8,11 L8,10 C8,9.44772 7.55228,9 7,9 C6.44772,9 6,9.44772 6,10 L6,11 L4,11 Z M3,18 C3,17.4477 3.44772,17 4,17 L16,17 L16,16 C16,15.4477 16.4477,15 17,15 C17.5523,15 18,15.4477 18,16 L18,17 L20,17 C20.5523,17 21,17.4477 21,18 C21,18.5523 20.5523,19 20,19 L18,19 L18,20 C18,20.5523 17.5523,21 17,21 C16.4477,21 16,20.5523 16,20 L16,19 L4,19 C3.44772,19 3,18.5523 3,18 Z" fill="#09244B"></path>
                                </g>
                            </g>
                    </svg>
                </div>
                <div class="s3d-smarto-tours__nav-button s3d-smarto-tours__floorplan-toggle" title="${this.i18n.t("SmartoTours.floor_show_or_hide")}">
                    <svg viewBox="0 0 183 186" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M160.6 27V159.8H23V84.6H75.8V77.4H91.8V100.6H39V143.8H75V117.4H91V143.8H143.8V103.8H113.4V87.8H143.8V43H75.8V27H160.6Z" fill="black"/>
                    </svg>
                </div>
                <div class="s3d-smarto-tours__nav-button" data-smarto-tours-nav title="${this.i18n.t("SmartoTours.menu")}">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M19.7471 15.7528L19.7471 16.7528L4.25195 16.7528L4.25195 15.7528L19.7471 15.7528ZM19.7471 11.4999L19.7471 12.4999L4.25195 12.4999L4.25195 11.4999L19.7471 11.4999ZM13.5352 7.24695L13.5352 8.24695L4.25195 8.24695L4.25195 7.24695L13.5352 7.24695Z" fill="#EB5757"/>
                    </svg>
                </div>
            </div>
            ${this.getNavButtons()}
            ${this.getScene(`
                <div class="s3d-smarto-tours__css-hotspots-wrapper">
                </div>    
            `)}
            <div class="s3d-smarto-tours__accelerometer-toggle">
                <button class="ButtonIconLeft" title="${this.i18n.t("SmartoTours.motion_view")}">
                    <span class="vr-option-text"></span>
                    <div class="checkbox-wrapper-6" style="margin-left: var(--space-2);">
                        <input name="" class="tgl tgl-light" data-accelerometer-toggle type="checkbox">
                        <label class="tgl-btn" for="data-hightlight-svg-elements"></label>
                    </div>
                </button>
            </div>
            ${this.getTitleContainer()}
            <style>
                .s3d-smarto-tours__css-hotspots-wrapper {
                    position: absolute;
                    inset: 0;               /* top:0; right:0; bottom:0; left:0 */
                    pointer-events: none;
                    overflow: visible;
                    z-index: 2;
                }

                [data-info-label-key]:hover {
                    z-index: 10;
                }
                
            </style>
            ${
				Array.isArray(this.connectedTours)
					? `
                <div class="connected-tours-wrapper visible">
                    ${this.connectedTours.map(
						(el) => `
                        <a href="${el.rel_tour_link.url}" data-connected-tour-link>${el.rel_tour_link.title}</a>    
                    `,
					)}
                </div>
            `
					: ""
			}
            <div class="flatplan-wrapper">
                <div class="flatplan-wrapper__nav">
                    ${uniqueByLevel
						.map((levelData, index) => {
							const title = window.lodash.get(this.customFloorTitles, levelData.tour_v2_premise_level, `${this.i18n.t("SmartoTours.floor")} ${levelData.tour_v2_premise_level}`);
							const order = window.lodash.get(this.customNavFloorsOrders, index, null);
							return `<div ${order ? `style="order: ${order}"` : ""} class="flat-plan-level-button" data-flatplan-floor-button="${levelData.tour_v2_premise_level}" data-aframe-src="#${levelData.tour_v2_premise_id}">
                                ${title}
                            </div>
                        `;
						})
						.join("")}
                </div>
                ${this.getFlatGenplan(this.flat_plan_data, this.data, this.flat_level_photos, this.flat_plan)}
            </div>
            <div data-textures-buttons class="s3d-smarto-tours__textures">
            </div>
        `;
	}

	findClosestScrollableParent(element) {
		let parent = element.parentElement;
		while (parent) {
			const style = window.getComputedStyle(parent);
			const overflowY = style.overflowY;
			const overflowX = style.overflowX;

			if (
				overflowY === "auto" ||
				overflowY === "scroll" ||
				overflowX === "auto" ||
				overflowX === "scroll" ||
				parent.scrollHeight > parent.clientHeight ||
				parent.scrollWidth > parent.clientWidth
			) {
				return parent;
			}
			parent = parent.parentElement;
		}
		return window;
	}
	getTextureGroupHoverImageItem({ x, y, textureImageId, textureGroupId, src }) {
		/*
            data-texture-image="${texGroup.tour_v2_single_texture_group_images_id}"
            data-texture-group-id="${textureGroupId}"
        */
		return `
            <a-image
                position="0 ${x} ${y}"
                rotation="0 0 0"
                width="1.5"
                height="1.5"
                data-tour-vr-texture-preview="${src}"
                data-texture-image="${textureImageId}"
                data-texture-group-id="${textureGroupId}"
                geometry="primitive: circle; radius: 0.75"
                material="side: front"
                class="collidable"
            ></a-image>
            <a-ring
                position="0 ${x} ${y}"
                rotation="0 0 0"
                radius-inner="0.75"
                radius-outer="0.88"
                material="side: double; color: white;"
            ></a-ring>
        `;
	}
}

class SmartoTours extends SmartoTourAssets {
	constructor(config) {
		super();
		this.$container = config.$container;
		this.lifecycle = new AbortController();
		this.data = Array.isArray(config.data) ? config.data : [];
		this.flat_level_photos = config.flat_level_photos || {};
		this.flat_plan = isJson(config.flat_plan) ? JSON.parse(config.flat_plan) : [];
		this.connectedTours = config.connectedTours;
		this.now = Date.now();
		this.SPHERE_RADIUS = 30;
		this.HOTSPOT_ASSETS_ID = "hotspot-img";
		this.HOTSPOT_TEXTURE_ASSETS_ID = "texture-hotspot-img";
		this.scrollableElement = config.scrollableElement || window;
		this.infoHotspotTranslations = config.infoHotspotTranslations || [];
		this.i18n = config.i18n || {
			t: (key) => key,
		};
		this.customFloorTitles = config.customFloorTitles || {};
		this.customNavFloorsOrders = config.customNavFloorsOrders || [];

		this.TITLE_ATTRIBUTE = "data-smarto-tours-title-container";
		this.audioMuted = true;

		this.updateAudioButton(true);

		this.defaultScene = config.defaultSceneIndex && this.data[config.defaultSceneIndex] ? this.data[config.defaultSceneIndex] : this.data[0];

		if (this.getUrlParam("scene")) {
			const index = this.data.findIndex((el) => el.tour_v2_premise_id == this.getUrlParam("scene"));
			if (index !== -1) this.defaultScene = this.data[index];
		}
		this.debugPerformance = config.debugPerformance === true || this.getUrlParam("tour_debug") === "1";
		this.textureVariants = new Map();
		this.panoramaLoader = new PanoramaLoader(this.data, (scene) => this.getPanoramaUrls(scene), this.markTourPerformance.bind(this));
		this.previewUrls = new Map();
		this.previewImages = new Map();
		this.flatPlanImages = new Map();
		this.markTourPerformance("config-ready");

		this.debouncedResize = window.lodash.debounce(() => {
			window.dispatchEvent(new Event("resize"));
		}, 200);

		this.navBar = new rxjs.BehaviorSubject({
			floorPlanVisible: false,
			navMenuVisible: false,
			texturesMenuVisible: false,
			connectedToursMenuVisible: true,
		});

		this.navBar.subscribe((visible) => {
			const flatPlan = this.$container.querySelector(".flatplan-wrapper");
			if (!flatPlan) return;
			flatPlan.classList.toggle("visible", visible.floorPlanVisible);
			if (visible.floorPlanVisible) this.handleFlatPlanImage(this.currentSceneId || this.defaultScene?.tour_v2_premise_id);
		});
		this.navBar.subscribe((visible) => {
			const navbar = this.$container.querySelector(".s3d-smarto-tours__navbar");
			if (!navbar) return;
			navbar.classList.toggle("visible", visible.navMenuVisible);
			//data-smarto-tours-nav
		});
		this.navBar.subscribe((visible) => {
			const navbar = this.$container.querySelector("[data-textures-buttons]");
			if (!navbar) return;
			navbar.classList.toggle("visible", visible.texturesMenuVisible);
			if (visible.texturesMenuVisible) this.loadTextureMenuPreviews(navbar);
		});

		this.data.forEach((el) => {
			const image_pin_data = el.image_pin_data;
			if (isJson(image_pin_data)) {
				el.image_pin_data = JSON.parse(image_pin_data);
			}
		});

		if (this.connectedTours) {
			this.navBar.subscribe((visible) => {
				const navbar = this.$container.querySelector(".connected-tours-wrapper");
				if (!navbar) return;
				navbar.classList.toggle("visible", visible.connectedToursMenuVisible);
				//data-smarto-tours-nav
			});
		}

		this.flat_plan_data = isJson(this.flat_plan) ? JSON.parse(this.flat_plan) : [];

		// this.i18n = {
		//     t: (key) => {
		//         // Implement translation logic here
		//         return key;
		//     }
		// }

		this.scene$ = new rxjs.BehaviorSubject({
			isLoading: false,
			sceneId: this.defaultScene ? `${this.defaultScene.tour_v2_premise_id}` : null,
			data: {
				...this.defaultScene,
			},
		});
	}

	init() {
		const listen = (element, event, handler) => element.addEventListener(event, handler, { signal: this.lifecycle.signal });
		if (!AFRAME.isComponentsRegistered) {
			this.registerHtmlProjectorComponent();
			// this.registerLaserEventsComponent();
			SmartoTours.enableTouchPitch(AFRAME.components["look-controls"]?.Component?.prototype);
			AFRAME.isComponentsRegistered = true;
		}

		this.$container.classList.add("s3d-smarto-tours");

		const uniqueByLevel = [...new Map(this.data.map((item) => [item.tour_v2_premise_level, item])).values()];

		this.$container.innerHTML = this.getLayout({ uniqueByLevel });
		this.markTourPerformance("scene-init");
		this.$container.querySelectorAll("[data-tour-panorama-retry]").forEach((button) => {
			listen(button, "click", () => {
				if (this.failedTransition) this.changeScene(this.failedTransition.sceneId, this.failedTransition.target);
			});
		});

		this.initShader();
		this.initCustomFullscreenHandler();

		for (const type of ["mouseover", "focusin", "pointerdown"]) {
			listen(this.$container, type, (event) => {
				this.openCssHotspotPreview(event);
				this.openCssTexturePreviews(event);
			});
		}
		listen(this.$container, "click", () => this.stopAutoRotation());

		listen(this.$container, "click", (evt) => {
			const target = evt.target.closest("[data-aframe-src]");
			if (target && !evt.target.closest("[data-texture-image]")) this.changeScene(target.getAttribute("data-aframe-src"), target);
		});


		listen(this.$container, "pointerdown", (evt) => {
			if (this.hasTouchInput()) {
				const hotspot = evt.target.closest("[data-hotspot-index]");
				this.$container.querySelectorAll("[data-hotspot-index].active").forEach((el) => el.classList.remove("active"));
				if (hotspot) {
					hotspot.classList.add("active");
				}
			}
			this.isPointerDown = true;
			this.pointerYDelta = 0;
			this.pointerYStart = evt.clientY;
			this.startScrollTop = this.scrollableElement === window ? window.scrollY : this.scrollableElement.scrollTop;
		});
		listen(this.$container, "pointermove", (evt) => {
			if (!this.isPointerDown) return;
			const isTouchDevice = this.hasTouchInput();
			const targetElement = this.scrollableElement;
			evt.preventDefault();

			this.pointerYDelta = evt.clientY - this.pointerYStart;
			this.handleFlatPlanPins();

			if (!isTouchDevice) return;

			if (targetElement === window) {
				requestAnimationFrame(() => {
					if (window.scrollY - this.pointerYDelta <= 0) return;
					window.scrollTo(0, this.startScrollTop - this.pointerYDelta);
				});
			} else {
				requestAnimationFrame(() => {
					if (targetElement.scrollTop - this.pointerYDelta <= 0) return;
					targetElement.scrollTo({
						top: this.startScrollTop - this.pointerYDelta,
						behavior: "instant",
					});
					// targetElement.scrollBy({ top: -this.pointerYDelta, behavior: 'instant'});
				});
			}
		});

		listen(this.$container, "pointerup", () => {
			this.isPointerDown = false;
		});

		listen(this.$container.querySelector(".s3d-smarto-tours__floorplan-toggle"), "click", () => {
			this.navBar.next({
				...Object.entries(this.navBar.value).reduce((acc, [key, value]) => {
					acc[key] = false;
					return acc;
				}, {}),
				floorPlanVisible: !this.navBar.value.floorPlanVisible,
			});
		});
		listen(this.$container.querySelector(".s3d-smarto-tours__textures-toggle"), "click", () => {
			this.navBar.next({
				...Object.entries(this.navBar.value).reduce((acc, [key, value]) => {
					acc[key] = false;
					return acc;
				}, {}),
				texturesMenuVisible: !this.navBar.value.texturesMenuVisible,
			});
		});
		listen(this.$container.querySelector("[data-smarto-tours-nav]"), "click", () => {
			this.navBar.next({
				...Object.entries(this.navBar.value).reduce((acc, [key, value]) => {
					acc[key] = false;
					return acc;
				}, {}),
				navMenuVisible: !this.navBar.value.navMenuVisible,
			});
		});

		if (this.connectedTours) {
			listen(this.$container.querySelector("[data-connected-tours-nav]"), "click", () => {
				this.navBar.next({
					...Object.entries(this.navBar.value).reduce((acc, [key, value]) => {
						acc[key] = false;
						return acc;
					}, {}),
					connectedToursMenuVisible: !this.navBar.value.connectedToursMenuVisible,
				});
			});
		}

		listen(this.$container.querySelector("[data-smarto-tours-audio-toggle]"), "click", () => {
			this.audioMuted = !this.audioMuted;
			this.updateAudioButton(false);
			const audio = this.activeAudio;
			if (audio) {
				audio.element.muted = this.audioMuted;
				if (this.audioMuted) audio.element.pause();
				else this.playSceneMedia(audio.element, audio.controller.signal);
			}
		});

		listen(this.scrollableElement, "scroll", this.debouncedResize);
		this.sceneSubscription = this.scene$.subscribe(({ data }) => {
			const menu = this.$container.querySelector("[data-textures-buttons]");
			menu.innerHTML = `
                ${
					Array.isArray(data.tour_v2_premises_textures)
						? data.tour_v2_premises_textures
								.map(
									(textureGroup) => `
                        <div 
                            data-texture="${textureGroup.tour_v2_single_texture_group_id}" 
                            data-aframe-src="#${data.tour_v2_premise_id}"
                            class="s3d-smarto-tours__texture-group-title"
                        >
                            ${textureGroup.tour_v2_single_texture_group_name}
                        </div>
                        <ul>
                            <li>
                                <button 
                                    class="s3d-smarto-tours__texture-button"
                                    data-texture-image="default"
                                    data-texture-group-id="${textureGroup.tour_v2_single_texture_group_id}"
                                    data-aframe-src="#${data.tour_v2_premise_id}"
                                    type="button"
                                >
                                    <span>${textureGroup.tour_v2_single_texture_group_title ? textureGroup.tour_v2_single_texture_group_title : "Default"}</span>
                                    ${
										textureGroup.tour_v2_single_texture_group_default_preview
											? `
                                        <img loading="lazy" alt="" data-tour-texture-preview="${textureGroup.tour_v2_single_texture_group_default_preview}"/>
                                    `
											: ""
									}
                                </button>
                            </li>
                            ${
								Array.isArray(textureGroup.tour_v2_single_texture_group_images)
									? textureGroup.tour_v2_single_texture_group_images
											.map(
												(texture) => `
                                <li>
                                    <button 
                                        class="s3d-smarto-tours__texture-button"
                                        data-texture-image="${texture.tour_v2_single_texture_group_images_id}" 
                                        data-texture-group-id="${textureGroup.tour_v2_single_texture_group_id}"
                                        data-aframe-src="#${data.tour_v2_premise_id}"
                                        type="button"
                                    >
                                        <span>${texture.tour_v2_single_texture_group_images_title}</span>
                                        ${
											texture.tour_v2_single_texture_group_images_preview
												? `
                                            <img loading="lazy" alt="" data-tour-texture-preview="${texture.tour_v2_single_texture_group_images_preview}"/>
                                        `
												: ""
										}
                                    </button>
                                </li>
                            `,
											)
											.join("")
									: ""
							}
                        </ul>
                `,
								)
								.join("")
						: ""
				}
            `;
			if (this.navBar.value.texturesMenuVisible) this.loadTextureMenuPreviews(menu);
			this.clearTextureVariants();
			this.$scene.querySelectorAll("[data-texture-sphere]").forEach((el) => el.remove());
			const currentScene = data;
			if (Array.isArray(currentScene.tour_v2_premises_textures)) {
				currentScene.tour_v2_premises_textures.forEach((textureGroup) => {
					this.$scene.insertAdjacentHTML(
						"beforeend",
						`
                        <a-sphere
                            data-texture-sphere="${textureGroup.tour_v2_single_texture_group_id}"
                            radius="${this.SPHERE_RADIUS - 0.1}"
                            scale="-1 1 1"
                            position="0 1.6 0"
                            rotation="0 0 0"
                            visible="false"
                            
                            segments-width='64',
                            segments-height='64',
                            material="transparent: true; shader: flat; side: back;"
                        ></a-sphere>    
                    `,
					);
				});
			}

			this.$container.querySelector(".s3d-smarto-tours__textures-toggle").style.display = Array.isArray(currentScene.tour_v2_premises_textures) ? "" : "none";

			const hasAudio = !!currentScene.tour_v2_premise_audio;
			this.updateAudioButton(!hasAudio);

			// if (!Array.isArray(currentScene.tour_v2_premises_textures)) {
			//     this.navBar.next({
			//         ...Object.entries(this.navBar.value).reduce((acc, [key, value]) => {
			//             acc[key] = false;
			//             return acc;
			//         }, {}),
			//         texturesMenuVisible: false
			//     });
			// }
		});

		listen(this.$container, "click", (event) => {
			const target = event.target.closest("[data-texture-image]");
			if (target) this.selectTextureVariant(target);
		});

		listen(this.$scene, "enter-vr", () => {
			this.is_in_vr = this.$scene.is("vr-mode");
			this.renderSceneHotSpots();
		});
		listen(this.$scene, "exit-vr", () => {
			this.is_in_vr = false;
			this.renderSceneHotSpots();
		});
		this.initAccelerometer();
		if (this.defaultScene) this.loadDefaultScene();
		else this.setPanoramaLoadingState("error");
	}

	destroy() {
		if (this.lifecycle.signal.aborted) return;
		this.lifecycle.abort();
		this.sceneTransition?.controller.abort();
		this.panoramaLoader.cancelObsoleteTasks([]);
		this.panoramaLoader.releaseUnused([]);
		this.sceneSubscription?.unsubscribe();
		this.navBar.complete();
		this.scene$.complete();
		this.debouncedResize.cancel();
		this.stopAutoRotation();
		this.yawTween?.kill();
		clearTimeout(this.mediaErrorTimer);
		this.clearVrPreview();
		this.removeVrModeHoverTextureGroupImages();
		this.clearTextureVariants();
		this.clearSceneVideo();
		this.clearSceneAudio();
		this.panoramaTexture?.texture.dispose();
		this.panoramaTexture = null;
		this.flatPlanImages.clear();
		this.previewImages.clear();
		this.cssFullPreview = null;
		this.$container.replaceChildren();
	}

	async selectTextureVariant(target) {
		const groupId = target.getAttribute("data-texture-group-id");
		const imageId = target.getAttribute("data-texture-image");
		const sphere = [...this.$scene.querySelectorAll("[data-texture-sphere]")]
			.find((element) => element.dataset.textureSphere === groupId);
		const sceneId = this.currentSceneId;
		const groups = this.panoramaLoader.getState(sceneId)?.scene.tour_v2_premises_textures;
		const group = Array.isArray(groups) && groups.find((item) => String(item.tour_v2_single_texture_group_id) === groupId);
		if (!sphere || !group) return;

		const previous = this.textureVariants.get(groupId);
		if (previous?.id === imageId) return;
		const variant = { id: imageId, controller: new AbortController(), texture: previous?.texture };
		this.textureVariants.set(groupId, variant);
		previous?.controller.abort();
		previous?.tween?.kill();
		this.removeVrModeHoverTextureGroupImages();

		const isDefault = imageId === "default";
		try {
			if (!isDefault) {
				const entries = group.tour_v2_single_texture_group_images;
				const entry = Array.isArray(entries) && entries.find((item) => String(item.tour_v2_single_texture_group_images_id) === imageId);
				const source = entry?.tour_v2_single_texture_group_images_img;
				const url = this.canonicalImageUrl(typeof source === "string" ? source : source?.url);
				if (!url) throw new Error("Missing texture variant URL");
				const image = await requestTourImage(url, { signal: variant.controller.signal });
				if (variant.controller.signal.aborted || !sphere.isConnected) return;
				const material = sphere.getObject3D("mesh")?.material;
				if (!material) throw new Error("Texture variant mesh unavailable");
				variant.texture = this.createTourTexture(image);
				material.map = variant.texture;
				material.needsUpdate = true;
				previous?.texture?.dispose();
				material.opacity = this.is_in_vr || sphere.getAttribute("visible") ? 1 : 0;
				sphere.setAttribute("visible", true);
				if (material.opacity === 0) variant.tween = gsap.to(material, { opacity: 1, duration: 0.25 });
			} else {
				const material = sphere.getObject3D("mesh")?.material;
				const hide = () => {
					sphere.setAttribute("visible", false);
					if (material) {
						material.map = null;
						material.needsUpdate = true;
					}
					variant.texture?.dispose();
					variant.texture = null;
				};
				if (variant.texture && material && !this.is_in_vr) variant.tween = gsap.to(material, { opacity: 0, duration: 0.25, onComplete: hide });
				else hide();
			}
			this.handleInfoHotspotTranslationsOnTextureChange(imageId);
		} catch {
			if (variant.controller.signal.aborted) return;
			variant.id = null;
			this.announceMediaError("SmartoTours.texture_error");
		}
	}

	clearTextureVariants() {
		for (const variant of this.textureVariants.values()) {
			variant.controller.abort();
			variant.tween?.kill();
			variant.texture?.dispose();
		}
		this.textureVariants.clear();
	}

	announceMediaError(key) {
		const status = this.$container.querySelector("[data-tour-media-error]");
		status.textContent = this.i18n.t(key);
		status.hidden = false;
		clearTimeout(this.mediaErrorTimer);
		this.mediaErrorTimer = setTimeout(() => {
			status.hidden = true;
		}, 4000);
	}

	loadTextureMenuPreviews(menu) {
		menu.querySelectorAll("img[data-tour-texture-preview]").forEach((img) => {
			img.src = img.dataset.tourTexturePreview;
			img.removeAttribute("data-tour-texture-preview");
		});
	}

	openCssTexturePreviews(event) {
		const menu = event.target.closest(".menu-container");
		if (!menu || (this.hasTouchInput() && event.type === "mouseover")) return;
		menu.querySelectorAll("[data-tour-texture-preview]").forEach((item) => {
			const url = this.canonicalImageUrl(item.dataset.tourTexturePreview);
			if (url) item.style.backgroundImage = `url(${JSON.stringify(url)})`;
			item.removeAttribute("data-tour-texture-preview");
		});
	}

	handleInfoHotspotTranslationsOnTextureChange(textureImageId) {
		this.$scene.querySelectorAll("[data-info-label-key]").forEach((label) => {
			const key = label.dataset.infoLabelKey;
			const variations = this.getInfoHotspotObjectByKey(key)?.info_hotspot_text_variations;
			const variation = Array.isArray(variations) && variations.find((entry) => entry.info_hotspot_text_variations_texture === textureImageId);
			const text = variation ? variation.info_hotspot_text_variations_title : this.getInfoHotspotTranslation(key);
			label.style.display = text ? "" : "none";
			label.querySelector(".hotspot-label__hover span").textContent = text || "";
			if (label.hasAttribute("data-fancybox-caption")) label.dataset.fancyboxCaption = text || "";
		});
	}

	loadDefaultScene() {
		return this.changeScene(this.defaultScene?.tour_v2_premise_id);
	}

	hasTouchInput() {
		return "ontouchstart" in window || navigator.maxTouchPoints > 0 || navigator.msMaxTouchPoints > 0;
	}

	canonicalImageUrl(url) {
		if (typeof url !== "string" || !url.trim()) return null;
		try {
			const canonical = new URL(url, document.baseURI);
			if (!["https:", "http:"].includes(canonical.protocol)) return null;
			canonical.hash = "";
			return canonical.href;
		} catch {
			return null;
		}
	}

	getPanoramaUrls(scene) {
		// The sphere of a video scene opens on the video's first frame ("first frame" button in wp-admin),
		// so the switch to the video is seamless. Cards and previews keep tour_v2_premise_img.
		const poster = scene.tour_v2_video_poster?.full ? scene.tour_v2_video_poster : null;
		const original = poster?.full || scene.tour_v2_premise_img || {};
		const variants = poster || scene.tour_v2_panorama_variants || {};
		const maxSize = this.$scene?.renderer?.capabilities.maxTextureSize || Infinity;
		const mobile = variants.mobile;
		const preview = variants.preview;
		const headset = this.checkVrMode() || AFRAME.utils.device.checkHeadsetConnected();
		const lighter = (isMobileDevice() && !headset) || original.width > maxSize || navigator.connection?.saveData;
		const preferred = lighter && mobile?.width <= maxSize ? mobile.url : original.width > maxSize ? preview?.url : null;
		const fallback = poster ? scene.tour_v2_premise_img?.url : null;
		return [...new Set([preferred, original.url, fallback].map((url) => this.canonicalImageUrl(url)).filter(Boolean))];
	}

	getPreviewUrl(sceneId) {
		const id = String(sceneId);
		if (this.previewUrls.has(id)) return this.previewUrls.get(id);
		const scene = this.panoramaLoader.getState(id)?.scene;
		if (!scene) return null;
		const original = scene.tour_v2_premise_img || {};
		const fullUrl = this.canonicalImageUrl(original.url);
		const fullPath = fullUrl?.split("?")[0];
		const mini = scene.tour_v2_premise_img_mini;
		const sizes = original.sizes || {};
		const attachmentPreviews = ["medium", "thumbnail"].map((size) => ({
			url: sizes[size], width: Number(sizes[`${size}-width`]), height: Number(sizes[`${size}-height`]),
		})).filter(({ width, height }) => width > 0 && height > 0);
		const candidates = [
			scene.tour_v2_panorama_variants?.preview,
			typeof mini === "string" ? { url: mini } : mini,
			...attachmentPreviews,
		];
		const preview = candidates.find((candidate) => {
			const url = this.canonicalImageUrl(candidate?.url);
			return url && url.split("?")[0] !== fullPath && !(candidate.width > 1200 || candidate.height > 800);
		});
		const url = this.canonicalImageUrl(preview?.url);
		this.previewUrls.set(id, url);
		return url;
	}

	openCssHotspotPreview(event) {
		const label = event.target.closest("[data-tour-scene-preview], [data-tour-info-preview]");
		if (!label || (this.hasTouchInput() && event.type === "mouseover")) return;
		const card = label.querySelector(".hotspot-label__hover");
		if (!card || card.querySelector("img")) return;
		const id = label.dataset.tourScenePreview;
		const url = id === undefined ? this.canonicalImageUrl(this.getInfoHotspotImage(label.dataset.tourInfoPreview)?.url) : this.getPreviewUrl(id);
		const original = id === undefined ? null : this.canonicalImageUrl(this.panoramaLoader.getState(id)?.scene.tour_v2_premise_img?.url);
		if (!url) {
			if (original) this.showCssFullPreview(card, original);
			return;
		}
		const image = this.getPreviewImage(url, id !== undefined);
		if (original && image.complete && !image.naturalWidth) {
			this.showCssFullPreview(card, original);
			return;
		}
		if (original && !image.complete) {
			image.addEventListener("error", () => {
				if (!card.isConnected || image.parentNode !== card) return;
				image.remove();
				if (label.matches(":hover, :focus-within, .active")) this.showCssFullPreview(card, original);
			}, { once: true });
		}
		card.appendChild(image);
	}

	showCssFullPreview(card, url) {
		if (!this.cssFullPreview) {
			const image = new Image();
			image.alt = "";
			image.crossOrigin = "anonymous";
			image.decoding = "async";
			this.cssFullPreview = image;
		}
		const image = this.cssFullPreview;
		if (image.src !== url) image.src = url;
		card.appendChild(image);
	}

	getPreviewImage(url, forWebGL = true) {
		const key = `${forWebGL}:${url}`;
		let image = this.previewImages.get(key);
		if (!image) {
			image = new Image();
			image.alt = "";
			// The same decoded image can be reused by a WebGL preview.
			if (forWebGL) image.crossOrigin = "anonymous";
			image.decoding = "async";
			image.src = url;
			this.previewImages.set(key, image);
		}
		return image;
	}

	markTourPerformance(name, sceneId, detail = {}) {
		if (!this.debugPerformance) return;
		performance.mark(`tour:${name}`, {
			detail: { sceneId, textures: this.$scene?.renderer?.info.memory.textures, ...detail },
		});
	}

	initCustomFullscreenHandler() {
		if (AFRAME.utils.device.isMobile()) {
			this.isCustomFullscreen = true;
		}
		if (AFRAME.utils.device.checkHeadsetConnected()) return;
		this.isCustomFullscreen = true;
		this.$container.querySelector("a-scene").setAttribute("xr-mode-ui", `enabled: ${AFRAME.utils.device.checkHeadsetConnected() ? "true" : "false"}`);
		this.$container.addEventListener("click", (evt) => {
			const target = evt.target.closest("[data-smarto-tours-fullscreen]");
			if (!target) return;
			if (!document.fullscreenElement) {
				this.$container.requestFullscreen().catch((err) => {
					console.error(`Error attempting to enable full-screen mode: ${err.message} (${err.name})`);
				});
			} else {
				document.exitFullscreen();
			}
		}, { signal: this.lifecycle.signal });

		document.addEventListener("fullscreenchange", () => {
			this.$container.querySelector("[data-smarto-tours-fullscreen]")?.classList.toggle("active", !!document.fullscreenElement);
		}, { signal: this.lifecycle.signal });

		document.querySelector(`.s3d-smarto-tours__menu`).insertAdjacentHTML('beforeend', `
            <div class="s3d-smarto-tours__nav-button s3d-smarto-tours__nav-button--fullscreen" title="${this.i18n.t("SmartoTours.fullscreen")}" data-smarto-tours-fullscreen>
                <svg class="s3d-smarto-tours__nav-button-icon--when-inactive" width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path fill-rule="evenodd" clip-rule="evenodd" d="M6 5.5C5.72386 5.5 5.5 5.72386 5.5 6V9C5.5 9.27614 5.27614 9.5 5 9.5C4.72386 9.5 4.5 9.27614 4.5 9V6C4.5 5.17157 5.17157 4.5 6 4.5H9C9.27614 4.5 9.5 4.72386 9.5 5C9.5 5.27614 9.27614 5.5 9 5.5H6ZM14.5 5C14.5 4.72386 14.7239 4.5 15 4.5H18C18.8284 4.5 19.5 5.17157 19.5 6V9C19.5 9.27614 19.2761 9.5 19 9.5C18.7239 9.5 18.5 9.27614 18.5 9V6C18.5 5.72386 18.2761 5.5 18 5.5H15C14.7239 5.5 14.5 5.27614 14.5 5ZM5 14.5C5.27614 14.5 5.5 14.7239 5.5 15V18C5.5 18.2761 5.72386 18.5 6 18.5H9C9.27614 18.5 9.5 18.7239 9.5 19C9.5 19.2761 9.27614 19.5 9 19.5H6C5.17157 19.5 4.5 18.8284 4.5 18V15C4.5 14.7239 4.72386 14.5 5 14.5ZM19 14.5C19.2761 14.5 19.5 14.7239 19.5 15V18C19.5 18.8284 18.8284 19.5 18 19.5H15C14.7239 19.5 14.5 19.2761 14.5 19C14.5 18.7239 14.7239 18.5 15 18.5H18C18.2761 18.5 18.5 18.2761 18.5 18V15C18.5 14.7239 18.7239 14.5 19 14.5Z" fill="#EB5757"/>
                </svg>
                <svg class="s3d-smarto-tours__nav-button-icon--when-active" width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path fill-rule="evenodd" clip-rule="evenodd" d="M9 4.5C9.27614 4.5 9.5 4.72386 9.5 5V8C9.5 8.82843 8.82843 9.5 8 9.5H5C4.72386 9.5 4.5 9.27614 4.5 9C4.5 8.72386 4.72386 8.5 5 8.5H8C8.27614 8.5 8.5 8.27614 8.5 8V5C8.5 4.72386 8.72386 4.5 9 4.5ZM15 4.5C15.2761 4.5 15.5 4.72386 15.5 5V8C15.5 8.27614 15.7239 8.5 16 8.5H19C19.2761 8.5 19.5 8.72386 19.5 9C19.5 9.27614 19.2761 9.5 19 9.5H16C15.1716 9.5 14.5 8.82843 14.5 8V5C14.5 4.72386 14.7239 4.5 15 4.5ZM4.5 15C4.5 14.7239 4.72386 14.5 5 14.5H8C8.82843 14.5 9.5 15.1716 9.5 16V19C9.5 19.2761 9.27614 19.5 9 19.5C8.72386 19.5 8.5 19.2761 8.5 19V16C8.5 15.7239 8.27614 15.5 8 15.5H5C4.72386 15.5 4.5 15.2761 4.5 15ZM16 15.5C15.7239 15.5 15.5 15.7239 15.5 16V19C15.5 19.2761 15.2761 19.5 15 19.5C14.7239 19.5 14.5 19.2761 14.5 19V16C14.5 15.1716 15.1716 14.5 16 14.5H19C19.2761 14.5 19.5 14.7239 19.5 15C19.5 15.2761 19.2761 15.5 19 15.5H16Z" fill="#EB5757"/>
                </svg>


            </div>
        `);
	}

	switchNavButtons(sceneId) {
		this.$container.querySelectorAll("[data-aframe-src]").forEach((btn) => {
			btn.classList.remove("ButtonIconLeft--secondary");
			btn.classList.remove("active");
			if (btn.getAttribute("data-aframe-src") === sceneId) {
				btn.classList.add("active");
				if (btn.classList.contains("flat-plan-pin")) return;
				btn.classList.add("ButtonIconLeft--secondary");
			}
		});
	}

	handleFlatPlanPins() {
		const flatPlanPins = this.$container.querySelectorAll(".flat-plan-pin.active");
		flatPlanPins.forEach((pin) => {
			const $activeFlatPlanPin = pin;
			const angleOfActiveFlatPlanPin = $activeFlatPlanPin.dataset.angle ? +$activeFlatPlanPin.dataset.angle : 0;
			const angleOffsetForCurrentPin = gsap.utils.mapRange(-180, 180, 0, 360, angleOfActiveFlatPlanPin);

			const cameraEl = document.querySelector("#cam");
			if (!cameraEl) return;

			let cameraYaw = cameraEl.getAttribute("rotation").y;

			cameraYaw = ((cameraYaw + 180) % 360) - 180;

			const panoramaYawMapRange = gsap.utils.mapRange(-180, 180, 0, 360, -cameraYaw);

			gsap.to($activeFlatPlanPin.querySelector("svg"), {
				x: 0,
				y: 0,
				xPercent: -50,
				yPercent: -50,
				rotate: panoramaYawMapRange + angleOffsetForCurrentPin - 180,
				duration: 0,
			});
		});
	}

	handleFlatPlanImage(sceneId) {
		const plan = this.$container.querySelector("[data-smarto-tours-flatplan]");
		const scene = this.panoramaLoader.getState(String(sceneId).replace(/^#/, ""))?.scene;
		if (!plan || !scene || !this.navBar.value.floorPlanVisible) return;
		const level = scene.tour_v2_premise_level || 1;
		const url = this.canonicalImageUrl(this.flat_level_photos[level]?.url);
		const currentImage = plan.querySelector("[data-smarto-tours-flatplan-image]");
		const status = plan.querySelector("[data-flat-plan-status]");
		const updateStatus = (image) => {
			if (image?.parentNode !== plan && image) return;
			const ready = image?.complete && image.naturalWidth > 0;
			plan.dataset.planReady = String(Boolean(ready));
			status.hidden = Boolean(ready) || !url;
			status.textContent = this.i18n.t(image?.complete && !ready ? "SmartoTours.floor_plan_error" : "SmartoTours.loading");
		};
		if (!url) {
			currentImage?.remove();
			updateStatus();
		} else if (currentImage?.src !== url) {
			currentImage?.remove();
			let image = this.flatPlanImages.get(url);
			if (!image) {
				image = new Image();
				image.alt = "";
				image.setAttribute("data-smarto-tours-flatplan-image", "");
				image.addEventListener("load", () => updateStatus(image));
				image.addEventListener("error", () => updateStatus(image));
				image.src = url;
				this.flatPlanImages.set(url, image);
			}
			plan.prepend(image);
			updateStatus(image);
		}

		plan.querySelectorAll("[data-preview-pin-level]").forEach((pin) => {
			pin.style.display = pin.dataset.previewPinLevel == level ? "" : "none";
		});
		this.$container.querySelectorAll("[data-flatplan-floor-button]").forEach((button) => {
			button.classList.toggle("active", button.dataset.flatplanFloorButton == level);
		});
		this.handleFlatPlanPins();
	}

	getTitleContainer() {
		return `
            <div ${this.TITLE_ATTRIBUTE}>
            </div>
        `;
	}

	getPanoramaLoadingContent() {
		return `
			<div class="panorama-loader">
				<div class="panorama-loader__orbit" aria-hidden="true"></div>
				<div class="panorama-loader__content">
					<p class="panorama-loader__room" data-tour-panorama-room hidden></p>
					<p class="panorama-loader__message" data-tour-panorama-message role="status">${this.i18n.t("SmartoTours.loading")}</p>
					<div class="panorama-loader__progress" data-tour-panorama-progress aria-hidden="true"><span></span><span></span></div>
					<button class="panorama-loader__retry" type="button" data-tour-panorama-retry hidden>${this.i18n.t("SmartoTours.retry")}</button>
				</div>
			</div>
		`;
	}

	getScene(children = "") {
		return `
            <a-scene 
                light="defaultLightsEnabled: false" 
                data-smarto-tours-a-frame-scene 
                embedded
                loading-screen="enabled: false"
                inspector="url: https://cdn.jsdelivr.net/gh/aframevr/aframe-inspector@master/dist/aframe-inspector.min.js"
                device-orientation-permission-ui="enabled: false"
            >
                <div data-custom-loading-screen data-panorama-stage="loading" class="s3d-smarto-tours__loading-screen" slot="loading-screen">
                    ${this.getPanoramaLoadingContent()}
                </div>
                <a-entity light="type: ambient; color: #fff"></a-entity>
                <a-assets>
                    <img crossorigin="anonymous" id="${this.HOTSPOT_ASSETS_ID}" src="../visits/wp-content/themes/3d/assets/tour-v2/smarto-tours-pin.svg"/>
                    <img crossorigin="anonymous" id="${this.HOTSPOT_TEXTURE_ASSETS_ID}" src="../visits/wp-content/themes/3d/assets/tour-v2/smarto-text ure-group-pin-preview.svg"/>

                </a-assets>
                <a-entity id="smarto-v3-right-laser-controller" laser-controls="hand: right" raycaster="objects: .collidable, .collidable-texture-group; far: ${this.SPHERE_RADIUS * 1.5}" laser-events></a-entity>
                <a-entity id="smarto-v3-left-laser-controller" laser-controls="hand: left" raycaster="objects: .collidable, .collidable-texture-group; far: ${this.SPHERE_RADIUS * 1.5}" laser-events></a-entity>

                <a-sky
                    material="shader: flat; side: back"
                    ${Object.entries(this.getSphereAttributes())
						.map(([key, value]) => `${key}="${value}"`)
						.join("\n")}
                >
                </a-sky>
                <a-videosphere 
                  muted="true"
                  autoplay="true"
                  loop="true"
                  ${Object.entries({ ...this.getSphereAttributes(), radius: this.SPHERE_RADIUS - 0.15 })
						.map(([key, value]) => `${key}="${value}"`)
						.join("\n")}
                  visible="false"
                ></a-videosphere>

                <!-- Camera + Cursor. -->
                ${this.getCamera()}
                ${children}
            </a-scene>
            <div class="s3d-smarto-tours__scene-status" data-tour-scene-status hidden>
                ${this.getPanoramaLoadingContent()}
            </div>
            <p class="s3d-smarto-tours__scene-status" data-tour-media-error role="status" hidden></p>
        `;
	}

	renderSceneHotSpots() {
		this.removeCurrentHotSpots();
		this.removeCssHotSpots();
		this.renderVrModeHotspots(this.$scene);
		this.renderCssHotspots();
		if (this.activeVideo?.shown) this.hideTextureHotspots();
	}

	removeCurrentHotSpots() {
		this.clearVrPreview();
		this.removeVrModeHoverTextureGroupImages();
		this.$title.textContent = "";
		this.$container.querySelectorAll(".collidable, .collidable-texture-group").forEach((el) => {
			el.parentNode.removeChild(el);
		});
		this.$container.querySelectorAll("[data-hotspot-preview-image]").forEach((img) => img.remove());
	}

	removeCssHotSpots() {
		this.$container.querySelector(".s3d-smarto-tours__css-hotspots-wrapper").innerHTML = "";
		this.cssFullPreview = null;
		this.$container.querySelectorAll("[html-projector]").forEach((el) => el.remove());
	}

	removeVrModeHoverTextureGroupImages() {
		const menu = this.vrTextureMenu;
		if (!menu) return;
		this.vrTextureMenu = null;
		menu.element.remove();
		menu.textures.forEach((texture) => texture.dispose());
	}

	renderVrModeHotspots(aScene) {
		if (this.isCustomFullscreen && !this.is_in_vr) return;
		const scene = this.panoramaLoader.getState(this.currentSceneId)?.scene;
		const camera = this.$camera;
		for (const hotspot of scene?.tour_v2_premise_hotspots || []) {
			if (hotspot.type === "info") continue;
			const pin = document.createElement("a-entity");
			const attributes = this.getHotspotAttributes(hotspot, scene);
			Object.entries(attributes).forEach(([key, value]) => pin.setAttribute(key, value));
			const previews = [];
			let hovered = false;
			const orient = (entity, offset) => {
				const update = () => {
					if (!entity.isConnected || !pin.isConnected) return;
					const direction = new THREE.Vector3().subVectors(camera.object3D.position, entity.object3D.position).normalize();
					entity.object3D.position.addScaledVector(direction, this.SPHERE_RADIUS * offset);
					entity.object3D.lookAt(camera.object3D.position);
				};
				if (entity.hasLoaded) update();
				else entity.addEventListener("loaded", update, { once: true });
			};

			aScene.appendChild(pin);
			if (hotspot.type === "scene") {
				pin.addEventListener("click", () => this.changeScene(pin.getAttribute("data-scene")));
				const showPreview = () => {
					if (!hovered || !pin.isConnected) return;
					if (!previews.length) {
						const template = document.createElement("template");
						template.innerHTML = this.createCurvedImageForHotspotPreview(hotspot);
						previews.push(...template.content.children);
						pin.after(template.content);
						for (const panel of previews) {
							const offset = panel.matches("a-troika-text") ? 0.1 : panel.matches("a-image") ? 0.08 : panel.hasAttribute("data-hotspot-preview-border") ? 0.06 : 0.09;
							orient(panel, offset);
						}
					}
					previews.forEach((panel) => {
						if (!panel.matches("a-image")) panel.setAttribute("visible", true);
					});
					const imagePanel = previews.find((panel) => panel.matches("a-image"));
					const url = this.getPreviewUrl(hotspot.source_scene_id);
					if (!imagePanel || !url) return;
					this.showVrPreview(pin, imagePanel, url);
				};
				pin.addEventListener("mouseenter", () => {
					hovered = true;
					this.$title.textContent = pin.getAttribute("data-text") || "";
					showPreview();
				});
				pin.addEventListener("mouseleave", () => {
					hovered = false;
					this.$title.textContent = "";
					this.clearVrPreview(pin);
					previews.forEach((panel) => panel.setAttribute("visible", false));
				});
				orient(pin, 0);
			} else if (hotspot.type === "texture") {
				orient(pin, 0.1);
				pin.addEventListener("click", () => this.renderVrModeHoverTextureGroupImages(pin));
			}
		}
	}

	async showVrPreview(pin, entity, url) {
		this.clearVrPreview();
		const preview = { pin, entity };
		this.vrPreview = preview;
		const image = this.getPreviewImage(url);
		try {
			if (image.decode) await image.decode();
			if (this.vrPreview !== preview || !entity.isConnected || !image.naturalWidth) return;
			if (!entity.hasLoaded) {
				await new Promise((resolve) => {
					entity.addEventListener("loaded", resolve, { once: true });
					preview.cancelReady = () => {
						entity.removeEventListener("loaded", resolve);
						resolve();
					};
				});
			}
			if (this.vrPreview !== preview || !entity.isConnected) return;
			const mesh = entity.getObject3D("mesh");
			if (!mesh) return;
			preview.texture = this.createTourTexture(image);
			preview.texture.offset.set(0, 0.04);
			preview.texture.repeat.set(0.66, 0.67);
			mesh.material.map = preview.texture;
			mesh.material.needsUpdate = true;
			entity.setAttribute("visible", true);
		} catch {
			if (this.vrPreview === preview) this.clearVrPreview();
		}
	}

	clearVrPreview(pin) {
		const preview = this.vrPreview;
		if (!preview || (pin && preview.pin !== pin)) return;
		this.vrPreview = null;
		preview.cancelReady?.();
		preview.entity.setAttribute("visible", false);
		const mesh = preview.entity.getObject3D("mesh");
		if (mesh && preview.texture) {
			mesh.material.map = null;
			mesh.material.needsUpdate = true;
			preview.texture.dispose();
		}
	}

	renderVrModeHoverTextureGroupImages(textureGroupPin) {
		const textureGroupId = textureGroupPin.getAttribute("data-texture-group-id");
		const { x, y, z } = textureGroupPin.object3D.position;

		const positionCloserToCamera = new THREE.Vector3();
		const camera = this.$camera;
		const dir = new THREE.Vector3();
		dir.subVectors(camera.object3D.position, textureGroupPin.object3D.position).normalize();
		positionCloserToCamera.copy(textureGroupPin.object3D.position).addScaledVector(dir, this.SPHERE_RADIUS * 0.1);

		const groups = this.panoramaLoader.getState(this.currentSceneId)?.scene.tour_v2_premises_textures;
		const textureGroup = Array.isArray(groups) && groups.find((group) => String(group.tour_v2_single_texture_group_id) === textureGroupId);
		if (!textureGroup) return;
		this.removeVrModeHoverTextureGroupImages();

		const textureGroupItemsPositions = this.vrTextureGroupItemsCoords;

		const vrTextureGroupHover = `
            <a-entity
                position="${positionCloserToCamera.x} ${positionCloserToCamera.y} ${positionCloserToCamera.z}"
                rotation="0 0 0"
                data-vr-texture-group-hover
            >
                ${this.getTextureGroupHoverImageItem({
					x: textureGroupItemsPositions[0].x,
					y: textureGroupItemsPositions[0].y,
					textureGroupId,
					textureImageId: "default",
					src: textureGroup.tour_v2_single_texture_group_default_preview ? textureGroup.tour_v2_single_texture_group_default_preview : "",
				})}
                ${
					Array.isArray(textureGroup.tour_v2_single_texture_group_images)
						? textureGroup.tour_v2_single_texture_group_images
								.map(
									(texGroup, index) => `
                    ${this.getTextureGroupHoverImageItem({
						x: textureGroupItemsPositions[index + 1].x,
						y: textureGroupItemsPositions[index + 1].y,
						textureGroupId,
						textureImageId: texGroup.tour_v2_single_texture_group_images_id,
						src: texGroup.tour_v2_single_texture_group_images_preview ? texGroup.tour_v2_single_texture_group_images_preview : "",
					})}
                    ${
						texGroup.tour_v2_single_texture_group_images_preview
							? `
                        <img 
                            id="${textureGroup.tour_v2_single_texture_group_id}-${texGroup.tour_v2_single_texture_group_images_id}" 
                            src="${texGroup.tour_v2_single_texture_group_images_preview}"
                        >
                        `
							: ""
					}
                `,
								)
								.join("")
						: ""
				}
            </a-entity>
        `;
		textureGroupPin.insertAdjacentHTML("afterend", vrTextureGroupHover);
		const menu = textureGroupPin.nextElementSibling;
		const previews = { element: menu, textures: new Set() };
		this.vrTextureMenu = previews;
		for (const item of menu.children) {
			const show = async () => {
				if (!item.isConnected) return;
				item.object3D.lookAt(camera.object3D.position);
				const url = this.canonicalImageUrl(item.dataset.tourVrTexturePreview);
				if (!url) return;
				const image = this.getPreviewImage(url);
				try {
					if (image.decode) await image.decode();
					if (this.vrTextureMenu !== previews || !image.naturalWidth) return;
					const material = item.getObject3D("mesh")?.material;
					if (!material) return;
					const texture = this.createTourTexture(image);
					previews.textures.add(texture);
					material.map = texture;
					material.needsUpdate = true;
				} catch {
					// Keep the option clickable when its preview is unavailable.
				}
			};
			if (item.hasLoaded) show();
			else item.addEventListener("loaded", show, { once: true });
		}
	}

	renderCssHotspots() {
		const cssContainer = document.querySelector(".s3d-smarto-tours__css-hotspots-wrapper");
		if (!cssContainer) return;
		if (!this.isCustomFullscreen || this.is_in_vr) return;
		const aScene = this.$scene;
		const hotspotTemplatesMap = {
			texture: this.getTextureGroupCss.bind(this),
			scene: this.getSceneCssHotspot.bind(this),
			info: this.getSceneCssInfoHotspot.bind(this),
		};

		this.data
			.filter((el) => el.tour_v2_premise_id === this.currentSceneId)
			.forEach((scene) => {
				if (!scene.tour_v2_premise_hotspots || !scene.tour_v2_premise_hotspots.length) return;
				scene.tour_v2_premise_hotspots.forEach((hotspot, index) => {
					const imgSrc = this.data.find((el) => el.tour_v2_premise_id === hotspot.source_scene_id) || { tour_v2_premise_img: { url: "" } };
					const title = this.data.find((el) => el.tour_v2_premise_id === hotspot.source_scene_id) || {};
					const safeId = window.lodash.uniqueId();
					const changeSceneAttribute = `data-aframe-src="#${hotspot.hotspot_id}"`;
					const isTouchDevice = this.hasTouchInput();
					if (!hotspotTemplatesMap[hotspot.type]) {
						console.warn(`No hotspot template for type: ${hotspot.type}`);
						return;
					}
					cssContainer.insertAdjacentHTML(
						"beforeend",
						hotspotTemplatesMap[hotspot.type]({
							hotspot,
							safeId,
							title,
							imgSrc,
							isTouchDevice,
							changeSceneAttribute,
							title_key: hotspot.title_key,
							index,
						}),
					);

					const hotspotEl = document.createElement("a-entity");
					hotspotEl.setAttribute("id", `hotspot-anchor-${safeId}`);
					hotspotEl.setAttribute("position", this.sphericalToCartesian(hotspot.theta, hotspot.phi));
					aScene.appendChild(hotspotEl);

					// Без setTimeout — просто після append:
					hotspotEl.setAttribute("html-projector", `element: #${safeId}`);
				});
			});
	}

	getTextureGroupCss({ hotspot, safeId, title, imgSrc, isTouchDevice, changeSceneAttribute, index }) {
		const currentScene = this.data.find((el) => {
			if (!Array.isArray(el.tour_v2_premises_textures)) return false;
			const textures = el.tour_v2_premises_textures.find((tex) => tex.tour_v2_single_texture_group_id === hotspot.hotspot_id.replace("texture-", ""));
			return textures;
		});
		const currentTextureGroup = currentScene ? currentScene.tour_v2_premises_textures.find((tex) => tex.tour_v2_single_texture_group_id === hotspot.hotspot_id.replace("texture-", "")) : null;

		if (!currentTextureGroup) {
			console.warn(`No texture found: ${hotspot.hotspot_id} ${currentScene}`);
			return "";
		}

		return `
            <div data-scene-id="${hotspot.source_scene_id}" data-hotspot-index="${index}"  class="menu-container" id="${safeId}">
                <button class="center-button">
                    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="24px" height="24px" viewBox="0 0 24 24" version="1.1">
                        <g stroke="none" stroke-width="1" fill="none" fill-rule="evenodd">
                            <g transform="translate(-1200.000000, 0.000000)">
                                <g id="settings_2_line" transform="translate(1200.000000, 0.000000)">
                                    <path d="M24,0 L24,24 L0,24 L0,0 L24,0 Z M12.5934901,23.257841 L12.5819402,23.2595131 L12.5108777,23.2950439 L12.4918791,23.2987469 L12.4918791,23.2987469 L12.4767152,23.2950439 L12.4056548,23.2595131 C12.3958229,23.2563662 12.3870493,23.2590235 12.3821421,23.2649074 L12.3780323,23.275831 L12.360941,23.7031097 L12.3658947,23.7234994 L12.3769048,23.7357139 L12.4804777,23.8096931 L12.4953491,23.8136134 L12.4953491,23.8136134 L12.5071152,23.8096931 L12.6106902,23.7357139 L12.6232938,23.7196733 L12.6232938,23.7196733 L12.6266527,23.7031097 L12.609561,23.275831 C12.6075724,23.2657013 12.6010112,23.2592993 12.5934901,23.257841 L12.5934901,23.257841 Z M12.8583906,23.1452862 L12.8445485,23.1473072 L12.6598443,23.2396597 L12.6498822,23.2499052 L12.6498822,23.2499052 L12.6471943,23.2611114 L12.6650943,23.6906389 L12.6699349,23.7034178 L12.6699349,23.7034178 L12.678386,23.7104931 L12.8793402,23.8032389 C12.8914285,23.8068999 12.9022333,23.8029875 12.9078286,23.7952264 L12.9118235,23.7811639 L12.8776777,23.1665331 C12.8752882,23.1545897 12.8674102,23.1470016 12.8583906,23.1452862 L12.8583906,23.1452862 Z M12.1430473,23.1473072 C12.1332178,23.1423925 12.1221763,23.1452606 12.1156365,23.1525954 L12.1099173,23.1665331 L12.0757714,23.7811639 C12.0751323,23.7926639 12.0828099,23.8018602 12.0926481,23.8045676 L12.108256,23.8032389 L12.3092106,23.7104931 L12.3186497,23.7024347 L12.3186497,23.7024347 L12.3225043,23.6906389 L12.340401,23.2611114 L12.337245,23.2485176 L12.337245,23.2485176 L12.3277531,23.2396597 L12.1430473,23.1473072 Z" fill-rule="nonzero"></path>
                                    <path d="M18,4 C18,3.44772 17.5523,3 17,3 C16.4477,3 16,3.44772 16,4 L16,5 L4,5 C3.44772,5 3,5.44772 3,6 C3,6.55228 3.44772,7 4,7 L16,7 L16,8 C16,8.55228 16.4477,9 17,9 C17.5523,9 18,8.55228 18,8 L18,7 L20,7 C20.5523,7 21,6.55228 21,6 C21,5.44772 20.5523,5 20,5 L18,5 L18,4 Z M4,11 C3.44772,11 3,11.4477 3,12 C3,12.5523 3.44772,13 4,13 L6,13 L6,14 C6,14.5523 6.44772,15 7,15 C7.55228,15 8,14.5523 8,14 L8,13 L20,13 C20.5523,13 21,12.5523 21,12 C21,11.4477 20.5523,11 20,11 L8,11 L8,10 C8,9.44772 7.55228,9 7,9 C6.44772,9 6,9.44772 6,10 L6,11 L4,11 Z M3,18 C3,17.4477 3.44772,17 4,17 L16,17 L16,16 C16,15.4477 16.4477,15 17,15 C17.5523,15 18,15.4477 18,16 L18,17 L20,17 C20.5523,17 21,17.4477 21,18 C21,18.5523 20.5523,19 20,19 L18,19 L18,20 C18,20.5523 17.5523,21 17,21 C16.4477,21 16,20.5523 16,20 L16,19 L4,19 C3.44772,19 3,18.5523 3,18 Z" fill="#09244B"></path>
                                </g>
                            </g>
                        </g>
                    </svg>
                </button>
                <div 
                    data-texture-image="default" 
                    data-texture-group-id="${currentTextureGroup.tour_v2_single_texture_group_id}"
                    class="option-item material-1"
                    data-tour-texture-preview="${currentTextureGroup.tour_v2_single_texture_group_default_preview || ""}"
                    style="background-position: center; background-repeat: no-repeat; background-size: cover;"
                >
                    <span class="option-label">
                        ${currentTextureGroup.tour_v2_single_texture_group_title ? currentTextureGroup.tour_v2_single_texture_group_title : "Default"}
                    </span>
                
                </div> 
                ${
					currentTextureGroup && Array.isArray(currentTextureGroup.tour_v2_single_texture_group_images)
						? currentTextureGroup.tour_v2_single_texture_group_images
								.map(
									(texture, index) => `
                    <div 
                        data-texture-image="${texture.tour_v2_single_texture_group_images_id}" 
                        data-texture-group-id="${currentTextureGroup.tour_v2_single_texture_group_id}"
                        class="option-item material-${index + 2}"
                        data-tour-texture-preview="${texture.tour_v2_single_texture_group_images_preview || ""}"
                        style="background-position: center; background-repeat: no-repeat; background-size: cover;"
                    >
                        <span class="option-label">
                            ${texture.tour_v2_single_texture_group_images_title}
                        </span>
                    
                    </div>    
                `,
								)
								.join("")
						: ""
				}
            </div>
        `;
	}

	getSceneCssHotspot({ hotspot, safeId, title, imgSrc, isTouchDevice, changeSceneAttribute, index }) {
		return `
            <div data-scene-id="${hotspot.source_scene_id}" data-hotspot-index="${index}" data-tour-scene-preview="${hotspot.source_scene_id}" class="hotspot-label hidden" id="${safeId}" ${isTouchDevice ? "" : changeSceneAttribute}>
                    <div class="hotspot-label__title"></div>
                    <div class="hotspot-label__hover">
                        <span>${title.tour_v2_premise_title || ""}</span>
                        ${
							isTouchDevice
								? `
                            <div class="hotspot-label__button" ${changeSceneAttribute}>
                                <div>
                                    ${this.i18n.t("SmartoTours.Go to")}
                                </div>
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                                    <path fill-rule="evenodd" clip-rule="evenodd" d="M17.2688 12.75L10.9528 19.487L12.0472 20.5129L19.5472 12.5129L20.028 12L19.5472 11.487L12.0472 3.48703L10.9528 4.51294L17.2688 11.25H4V12.75H17.2688Z" fill="var(--border-brand-800)"/>
                                </svg>
                            </div>   
                        `
								: ""
						}
                </div>
            </div>
        `;
	}

	getSceneCssInfoHotspot({ hotspot, safeId, title, imgSrc, isTouchDevice, changeSceneAttribute, title_key, index }) {
		const hasImage = this.getInfoHotspotImage(title_key);
		const size = this.getInfoHotspotIconSize(title_key) ? this.getInfoHotspotIconSize(title_key) + "px" : "10px";
		const data = this.getInfoHotspotObjectByKey(title_key) || {};

		const textStyles = data.info_hotspot_text_color
			? `
        background-color: ${this.addOpacityToHex(data.info_hotspot_text_color, 0.15)};
        padding: 4px;
        border-radius: 12px;
        backdrop-filter: blur(10px);
      `
			: "";

		return `
            <div data-info-label-key="${title_key}" ${hasImage ? `data-tour-info-preview="${title_key}"` : ""} ${hasImage ? `data-fancybox-open="${hasImage.url}" data-fancybox-caption="${this.getInfoHotspotTranslation(title_key)}"` : ""} data-scene-id="${hotspot.source_scene_id}" data-hotspot-index="${index}" class="hotspot-label hotspot-label--info hidden ${hasImage ? "hotspot-label--has-image" : ""}" id="${safeId}" ${isTouchDevice ? "" : changeSceneAttribute}>
                <div class="hotspot-label__title " style="width: ${size}; height: ${size};">
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" width="${size}" height="${size}">
                        <circle cx="12" cy="12" r="10" stroke="var(--color-brand-800)" stroke-width="1.5"/>
                        <path d="M12 17V11" stroke="var(--color-brand-800)" stroke-width="1.5" stroke-linecap="round"/>
                        <circle cx="1" cy="1" r="1" transform="matrix(1 0 0 -1 11 9)" fill="var(--color-brand-800)"/>
                    </svg>
                </div>
                <div class="hotspot-label__hover">
                    <span style="${textStyles}">${this.getInfoHotspotTranslation(title_key)}</span>
                </div>
            </div>
        `;
	}

	async changeScene(sceneId, target) {
		const id = String(sceneId ?? "").replace(/^#/, "");
		const record = this.panoramaLoader.getState(id);
		if (this.lifecycle.signal.aborted || !record || this.sceneTransition?.id === id) return;

		this.sceneTransition?.controller.abort();
		this.sceneTransition = null;
		this.failedTransition = null;
		this.panoramaLoader.cancelObsoleteTasks([id, this.currentSceneId]);
		if (this.currentSceneId === id) {
			this.setPanoramaLoadingState(null);
			this.panoramaLoader.releaseUnused([id]);
			return;
		}

		const controller = new AbortController();
		this.sceneTransition = { id, controller };
		this.panoramaLoader.releaseUnused([id, this.currentSceneId]);
		const first = !this.currentSceneId;
		const room = record.scene.tour_v2_premise_title;
		this.setPanoramaLoadingState("loading", room);
		if (!first) this.markTourPerformance("scene-switch-start", id);
		try {
			const sceneReady = this.waitForScene(controller.signal);
			const variants = record.scene.tour_v2_video_poster?.full ? record.scene.tour_v2_video_poster : record.scene.tour_v2_panorama_variants;
			// Legacy scenes have one usable URL, so their download can overlap A-Frame startup.
			if (variants?.mobile || variants?.preview) await sceneReady;
			if (controller.signal.aborted) return;
			if (!this.getPanoramaUrls(record.scene).length && record.scene.tour_v2_premise_video) {
				// Video-only scene (no tour_v2_premise_img): the video itself is the panorama.
				await sceneReady;
				if (controller.signal.aborted) return;
				this.clearPanorama();
			} else {
				const [asset] = await Promise.all([
					this.panoramaLoader.loadScene(id, { priority: first ? "critical" : "user" }),
					sceneReady,
				]);
				if (controller.signal.aborted) return;
				this.setPanoramaLoadingState("rendering", room);
				await this.displayPanorama(asset, controller.signal);
			}
		} catch (error) {
			if (controller.signal.aborted) return;
			controller.abort();
			this.sceneTransition = null;
			this.failedTransition = { sceneId: id, target };
			record.status = "error";
			record.error = error;
			this.setPanoramaLoadingState("error", room);
			return;
		}
		if (controller.signal.aborted) return;

		this.sceneTransition = null;
		record.status = "ready";
		this.commitScene(id, record.scene, target);
		this.setPanoramaLoadingState(null);
		this.markTourPerformance(first ? "scene-visible" : "scene-switch-visible", id);
		if (this.debugPerformance) {
			performance.measure(first ? "tour:first-frame" : "tour:scene-switch", first ? "tour:config-ready" : "tour:scene-switch-start", first ? "tour:scene-visible" : "tour:scene-switch-visible");
		}
		this.preloadNeighbor(id, record.scene);
		window.dispatchEvent(new Event("smarto-tours-scene-changed"));
	}

	waitForScene(signal) {
		const scene = this.$scene;
		if (scene.hasLoaded) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const finish = (error) => {
				clearTimeout(timeout);
				scene.removeEventListener("loaded", ready);
				signal.removeEventListener("abort", abort);
				if (error) reject(error);
				else resolve();
			};
			const ready = (event) => {
				if (event.target === scene) finish();
			};
			const abort = () => finish(new DOMException("Panorama superseded", "AbortError"));
			const timeout = setTimeout(() => finish(new Error("A-Frame initialization timed out")), 15000);
			scene.addEventListener("loaded", ready);
			signal.addEventListener("abort", abort, { once: true });
		});
	}

	// Dark empty sky under a video that has no panorama image yet (the untextured sky would be white).
	clearPanorama() {
		const material = this.$container.querySelector("a-sky")?.getObject3D("mesh")?.material;
		if (material) {
			material.map = null;
			material.color?.set(0x000000);
			material.needsUpdate = true;
		}
		this.panoramaTexture?.texture.dispose();
		this.panoramaTexture = null;
	}

	displayPanorama({ image, url }, signal) {
		const sky = this.$container.querySelector("a-sky");
		const mesh = sky?.getObject3D("mesh");
		if (!mesh?.material) return Promise.reject(new Error("Panorama mesh unavailable"));
		const material = mesh.material;
		const previous = this.panoramaTexture;
		const texture = previous?.url === url ? previous.texture : this.createTourTexture(image);
		const previousAfterRender = mesh.onAfterRender;

		// The sky owns this map. A-Frame's shared material system never caches it.
		material.map = texture;
		material.color?.set(0xffffff);
		material.needsUpdate = !previous;
		return new Promise((resolve, reject) => {
			const finish = (error) => {
				clearTimeout(timeout);
				signal.removeEventListener("abort", abort);
				mesh.onAfterRender = previousAfterRender;
				if (error) {
					material.map = previous?.texture || null;
					material.needsUpdate = true;
					if (previous?.texture !== texture) texture.dispose();
					reject(error);
				} else {
					this.panoramaTexture = { url, texture };
					if (previous && previous.texture !== texture) previous.texture.dispose();
					resolve();
				}
			};
			const abort = () => finish(new DOMException("Panorama superseded", "AbortError"));
			const timeout = setTimeout(() => finish(new Error("Panorama frame timed out")), 10000);
			signal.addEventListener("abort", abort, { once: true });
			mesh.onAfterRender = function (renderer, scene, camera, geometry, renderedMaterial, group) {
				previousAfterRender.call(this, renderer, scene, camera, geometry, renderedMaterial, group);
				if (renderedMaterial.map === texture && !renderer.getContext().isContextLost()) finish();
			};
		});
	}

	createTourTexture(image) {
		const texture = new AFRAME.THREE.Texture(image);
		texture.colorSpace = AFRAME.THREE.SRGBColorSpace;
		texture.generateMipmaps = false;
		texture.minFilter = AFRAME.THREE.LinearFilter;
		texture.needsUpdate = true;
		return texture;
	}

	setPanoramaLoadingState(state, room) {
		const initial = this.$container.querySelector("[data-custom-loading-screen]");
		const compact = this.$container.querySelector("[data-tour-scene-status]");
		if (!state && this.currentSceneId) initial?.remove();
		const status = this.currentSceneId ? compact : initial;
		compact.hidden = !this.currentSceneId || !state;
		if (!status || !state) return;
		const labels = { loading: "SmartoTours.panorama_loading", rendering: "SmartoTours.panorama_rendering", error: "SmartoTours.panorama_error" };
		const title = status.querySelector("[data-tour-panorama-room]");
		title.textContent = room || "";
		title.hidden = !room;
		status.dataset.panoramaStage = state;
		const key = labels[state];
		const message = this.i18n.t(key);
		status.querySelector("[data-tour-panorama-message]").textContent = message === key && state !== "error" ? this.i18n.t("SmartoTours.loading") : message;
		status.querySelector("[data-tour-panorama-progress]").hidden = state === "error";
		status.querySelector("[data-tour-panorama-retry]").hidden = state !== "error" || !this.failedTransition;
	}

	preloadNeighbor(id, scene) {
		const connection = navigator.connection;
		const constrained = connection?.saveData || /(^|-)2g$|^3g$/.test(connection?.effectiveType || "");
		const neighbors = (scene.tour_v2_premise_hotspots || [])
			.filter((hotspot) => hotspot.type === "scene")
			.map((hotspot) => String(hotspot.source_scene_id ?? hotspot.hotspot_id));
		const neighbor = !constrained && !this.checkVrMode() && neighbors.find((candidate) => candidate !== id && this.panoramaLoader.getState(candidate));
		this.panoramaLoader.releaseUnused(neighbor ? [id, neighbor] : [id]);
		if (!neighbor) return;

		// Defer speculative work until the first frame has been rendered and the browser is idle.
		const preload = () => {
			if (this.lifecycle.signal.aborted || this.currentSceneId !== id || this.sceneTransition || this.checkVrMode()) return;
			this.panoramaLoader.loadScene(neighbor, { priority: "preload" }).catch(() => {});
		};
		if (window.requestIdleCallback) window.requestIdleCallback(preload);
		else setTimeout(preload, 200);
	}

	commitScene(id, currentScene, target) {
		const sceneId = `#${id}`;
		this.stopAutoRotation();
		this.yawTween?.kill();
		this.currentSceneId = id;
		this.switchNavButtons(sceneId);
		this.renderSceneHotSpots();
		this.handleFlatPlanPins();
		this.handleFlatPlanImage(sceneId);
		this.scene$.next({ sceneId: id, data: currentScene });
		this.handleVideoSphereOnChange(id);
		this.handleAudioOnChange(id);

		this.insertUrlParam();
		this.changeConnectedToursLinks();

		if (!this.checkVrMode() && !target?.closest?.(".hotspot-label")) {
			const lookControl = this.$camera.components["look-controls"];
			if (lookControl) {
				const targetYaw = THREE.MathUtils.degToRad(+currentScene.default_yaw || 0);
				this.yawTween = gsap.to(lookControl.yawObject.rotation, {
					y: targetYaw,
					duration: 1,
					ease: "power2.inOut",
					onComplete: () => {
						if (this.currentSceneId === id && +currentScene.autoplay_speed) this.startAutoRotation(currentScene.autoplay_speed);
					},
				});
			}
		}
	}

	changeConnectedToursLinks() {
		if (!this.connectedTours) return;
		this.$container.querySelectorAll(".connected-tours-wrapper a").forEach((link) => {
			const url = new URL(link.href);
			url.searchParams.set("scene", this.currentSceneId);
			link.href = url.toString();
		});
	}

	handleVideoSphereOnChange(sceneId) {
		this.clearSceneVideo();
		this.showTextureHotspots();
		const scene = this.panoramaLoader.getState(sceneId)?.scene;
		const url = scene?.tour_v2_premise_video;
		if (!url) return;

		const video = document.createElement("video");
		const controller = new AbortController();
		const { signal } = controller;
		// With the first-frame poster the sphere already shows what the video starts with: no spinner needed.
		const state = { video, controller, poster: Boolean(scene.tour_v2_video_poster?.full) };
		this.activeVideo = state;
		video.id = `video-${sceneId}`;
		video.muted = true;
		video.defaultMuted = true;
		video.loop = true;
		video.playsInline = true;
		video.preload = "auto";
		video.crossOrigin = "anonymous";
		// Keep this element in the render tree for iOS Safari's media readiness events.
		video.style.cssText = "position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;";
		video.setAttribute("aria-hidden", "true");

		const stopWaiting = () => {
			clearInterval(state.poll);
			clearTimeout(state.timeout);
			clearTimeout(state.revealFallback);
		};
		const fail = () => {
			if (signal.aborted) return;
			this.clearSceneVideo();
			this.showTextureHotspots();
			this.announceMediaError("SmartoTours.video_error");
		};
		const ready = () => {
			if (signal.aborted || state.texture || video.readyState < 2) return;
			const sphere = this.$videoSphere;
			const material = sphere.getObject3D("mesh")?.material;
			if (!material) return fail();
			stopWaiting();
			state.texture = new AFRAME.THREE.VideoTexture(video);
			state.texture.colorSpace = AFRAME.THREE.SRGBColorSpace;
			material.map = state.texture;
			material.needsUpdate = true;
			// Show the sphere only once a decoded frame is on screen, then cross-fade over the panorama,
			// so neither an empty texture nor a hard cut is visible.
			const reveal = () => {
				if (signal.aborted || state.shown) return;
				state.shown = true;
				state.texture.needsUpdate = true;
				this.hideVideoLoadingSpinner();
				this.hideTextureHotspots();
				const fade = !this.is_in_vr;
				if (fade) {
					material.transparent = true;
					material.opacity = 0;
				}
				sphere.setAttribute("visible", true);
				if (!fade) return;
				state.tween = gsap.to(material, {
					opacity: 1,
					duration: 0.35,
					ease: "power1.out",
					onComplete: () => {
						material.transparent = false;
						material.needsUpdate = true;
					},
				});
			};
			if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(reveal);
			else video.addEventListener("playing", reveal, { once: true, signal });
			// Safety net: if no frame is reported (e.g. autoplay blocked), show the video as before.
			state.revealFallback = setTimeout(reveal, 1500);
			this.playSceneMedia(video, signal);
		};
		video.addEventListener("canplay", ready, { signal });
		video.addEventListener("error", fail, { signal });
		signal.addEventListener("abort", stopWaiting, { once: true });
		state.poll = setInterval(ready, 200);
		state.timeout = setTimeout(fail, 30000);
		if (!state.poster) this.showVideoLoadingSpinner();
		this.$container.appendChild(video);
		video.src = url;
	}

	clearSceneVideo() {
		const state = this.activeVideo;
		if (!state) return;
		this.activeVideo = null;
		state.controller.abort();
		state.tween?.kill();
		const sphere = this.$videoSphere;
		sphere.setAttribute("visible", false);
		const material = sphere.getObject3D("mesh")?.material;
		if (state.texture && material) {
			material.map = null;
			material.opacity = 1;
			material.transparent = false;
			material.needsUpdate = true;
		}
		state.texture?.dispose();
		state.video.pause();
		state.video.removeAttribute("src");
		state.video.load();
		state.video.remove();
		this.hideVideoLoadingSpinner();
	}

	playSceneMedia(element, signal) {
		element.play()?.catch(() => {
			if (signal.aborted) return;
			const resume = () => {
				this.$container.removeEventListener("click", resume);
				this.$container.removeEventListener("touchstart", resume);
				if (!signal.aborted && (element.tagName === "VIDEO" || !this.audioMuted)) element.play()?.catch(() => {});
			};
			this.$container.addEventListener("click", resume, { once: true, signal });
			this.$container.addEventListener("touchstart", resume, { once: true, signal });
		});
	}

	showVideoLoadingSpinner() {
		if (this.$container.querySelector("[data-video-loading-spinner]")) return;
		const spinner = document.createElement("div");
		spinner.setAttribute("data-video-loading-spinner", "");
		spinner.style.cssText = "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;z-index:10;pointer-events:none;";
		spinner.innerHTML = '<div class="loader" aria-hidden="true"></div>';
		this.$container.appendChild(spinner);
	}

	hideVideoLoadingSpinner() {
		const spinner = this.$container.querySelector("[data-video-loading-spinner]");
		if (spinner) spinner.remove();
	}

	handleAudioOnChange(sceneId) {
		this.clearSceneAudio();
		const url = this.panoramaLoader.getState(sceneId)?.scene.tour_v2_premise_audio;
		this.updateAudioButton(!url);
		if (!url) return;

		const element = new Audio();
		const controller = new AbortController();
		this.activeAudio = { element, controller };
		element.loop = true;
		element.preload = "none";
		element.muted = this.audioMuted;
		element.setAttribute("data-scene-audio", `audio-${sceneId}`);
		element.style.cssText = "position:absolute;width:0;height:0;pointer-events:none;";
		this.$container.appendChild(element);
		element.src = url;
		if (!this.audioMuted) this.playSceneMedia(element, controller.signal);
	}

	clearSceneAudio() {
		const state = this.activeAudio;
		if (!state) return;
		state.controller.abort();
		state.element.pause();
		state.element.removeAttribute("src");
		state.element.load();
		state.element.remove();
		this.activeAudio = null;
	}

	updateAudioButton(hide) {
		const btn = this.$container.querySelector("[data-smarto-tours-audio-toggle]");
		if (!btn) return;
		btn.style.display = hide ? "none" : "";
		const iconOn = btn.querySelector(".s3d-smarto-tours__audio-icon--on");
		const iconOff = btn.querySelector(".s3d-smarto-tours__audio-icon--off");
		if (iconOn) iconOn.style.display = this.audioMuted ? "none" : "";
		if (iconOff) iconOff.style.display = this.audioMuted ? "" : "none";
	}

	showTextureHotspots() {
		this.$container.querySelectorAll('[data-scene-id*="texture"], .s3d-smarto-tours__textures-toggle, [data-textures-buttons]').forEach((el) => {
			el.style.visibility = "";
		});
		this.$container.querySelectorAll(".collidable-texture-group").forEach((el) => {
			el.setAttribute("visible", true);
		});
	}

	hideTextureHotspots() {
		this.$container.querySelectorAll('[data-scene-id*="texture"], .s3d-smarto-tours__textures-toggle, [data-textures-buttons]').forEach((el) => {
			el.style.visibility = "hidden";
		});
		this.$container.querySelectorAll(".collidable-texture-group").forEach((el) => {
			el.setAttribute("visible", false);
		});
	}

	startAutoRotation(speed) {
		this.stopAutoRotation();
		const lookControl = this.$camera.components["look-controls"];
		if (!lookControl?.yawObject || !+speed) return;
		const tick = () => {
			if (!this.$scene?.isConnected) {
				this.stopAutoRotation();
				return;
			}
			lookControl.yawObject.rotation.y -= +speed * 0.00025;
			this.autoRotateId = requestAnimationFrame(tick);
			this.handleFlatPlanPins();
		};
		this.autoRotateId = requestAnimationFrame(tick);
	}

	stopAutoRotation() {
		cancelAnimationFrame(this.autoRotateId);
		this.autoRotateId = null;
	}

	setCameraYaw(yaw) {
		const rig = document.querySelector("#rig");
		const cam = document.querySelector("#cam");

		rig.setAttribute("position", "0 0 0");

		rig.setAttribute("rotation", `0 ${yaw} 0`);

		cam.setAttribute("rotation", "0 0 0");
	}

	createCurvedImageForHotspotPreview(hotspot) {
		// Нові дані
		const phi = hotspot.phi;
		const theta = hotspot.theta;
		// Позиція на сфері
		const { x, y, z } = this.sphericalToCartesian(theta, phi, this.SPHERE_RADIUS);

		if (hotspot.type !== "scene") return "";

		const currentScene = this.panoramaLoader.getState(hotspot.source_scene_id)?.scene || {};

		const text = currentScene.tour_v2_premise_title || "";
		const textLength = text.length;
		const previewUrl = this.getPreviewUrl(hotspot.source_scene_id);

		const YOffset = y + this.SPHERE_RADIUS / 10;
		const textAndBgYPosition = YOffset - this.SPHERE_RADIUS / 5 / 2 + this.SPHERE_RADIUS / 5 + 0.1;
		return `
            ${previewUrl ? `<a-image
                data-hotspot-preview-image="#${hotspot.source_scene_id}"
                width="${this.SPHERE_RADIUS / 2.5 - 0.2}" 
                height="${this.SPHERE_RADIUS / 5 - 0.2}" 
                position="${x} ${YOffset} ${z}" 
                look-at="#cam"
                material="side: front; offset: 0 0.04; repeat: 0.66 0.67"
                animation="property: scale; from: 0.85 0.85 0.85; to: 1 1 1; dur: 500; easing: easeInOutQuad; dir: alternate"
                visible="false"
            ></a-image>

            <a-plane 
                data-hotspot-preview-image="#${hotspot.source_scene_id}"
                data-hotspot-preview-border
                color="#000"
                material="transparent: false"
                position="${x} ${YOffset} ${z}"
                width="${this.SPHERE_RADIUS}" 
                height="${this.SPHERE_RADIUS / 5 + 1}"
                visible="false"
            ></a-plane>` : ""}

            <a-troika-text
                data-hotspot-preview-image="#${hotspot.source_scene_id}" 
                position="${x} ${textAndBgYPosition} ${z}"
                align="center"
                color="#000"
                look-at="#cam"
                value="${text}"
                animation="property: scale; from: 0.85 0.85 0.85; to: 1 1 1; dur: 500; easing: easeInOutQuad; dir: alternate"
                visible="false"
                outline-width="0"
                outline-color="#000"
                font-size="${window.lodash.floor(this.SPHERE_RADIUS / 30, 2)}"
            ></a-troika-text>

            <a-plane 
                data-hotspot-preview-image="#${hotspot.source_scene_id}"
                color="#ffffff"
                material="transparent: false"
                position="${x} ${textAndBgYPosition} ${z}"
                width="${(textLength * (this.SPHERE_RADIUS / 25)) / 1.8}"
                height="${this.SPHERE_RADIUS / 15 - 0.3}"
                visible="false"
            ></a-plane>
        `;
	}
	getHotspotAttributes(hotspot, scene) {
		const source_scene = this.data.find((el) => el.tour_v2_premise_id == hotspot.source_scene_id) || {};

		const src = hotspot.type == "scene" ? `#${this.HOTSPOT_ASSETS_ID}` : `#${this.HOTSPOT_TEXTURE_ASSETS_ID}`;

		if (hotspot.type == "texture") {
			return {
				class: "collidable-texture-group",
				clickable: "",
				geometry: `primitive: box; width: ${this.SPHERE_RADIUS / 15}; height: ${this.SPHERE_RADIUS / 15}; depth: ${this.SPHERE_RADIUS / 30}; segmentsWidth: 16`,
				scale: "1 1 1",
				material: `src: ${src}; side: front; transparent: true`,
				position: this.sphericalToCartesian(hotspot.theta, hotspot.phi, this.SPHERE_RADIUS * 0.95),
				"data-texture-group-id": hotspot.hotspot_id.replace("texture-", ""),
				visible: true,
			};
		}

		return {
			class: "collidable",
			// 'gltf-model': `#${this.HOTSPOT_ASSETS_ID}`,
			clickable: "",
			"data-scene": hotspot.source_scene_id !== undefined && source_scene ? `#${source_scene.tour_v2_premise_id}` : "",
			geometry: `primitive: box; width: ${this.SPHERE_RADIUS / 15}; height: ${this.SPHERE_RADIUS / 10}; depth: ${this.SPHERE_RADIUS / 30}; segmentsWidth: 16`,
			scale: "1 1 1",
			"data-text": hotspot.text || "fefe",
			material: `src: ${src}; side: front; transparent: true`,
			position: this.sphericalToCartesian(hotspot.theta, hotspot.phi, this.SPHERE_RADIUS * 0.95),
			visible: true,
		};
	}
	getSphereAttributes() {
		return {
			"data-sphere": "",
			radius: this.SPHERE_RADIUS,
			position: "0 1.6 0",
			scale: "-1 1 1",
			"segments-width": "64",
			"segments-height": "64",
		};
	}
	getTextAttributes(hotspot) {
		return {
			value: hotspot.text_key + "1",
			color: "#ffffff",
			align: "center",
			geometry: "primitive:plane",
			position: this.sphericalToCartesian(hotspot.theta, hotspot.phi, this.SPHERE_RADIUS * 0.8),
			"look-at": "#cam",
		};
	}

	checkVrMode() {
		return this.$scene.is("vr-mode");
	}

	initShader() {
		if (AFRAME.sphereShader_inited) return;
		AFRAME.registerShader("fade", {
			schema: {
				src: { type: "map", is: "uniform" },
				target: { type: "map", is: "uniform" },
				progress: { type: "number", is: "uniform", default: 0.0 },
			},

			raw: false,
			fragmentShader: `
                varying vec2 vUV;
                uniform sampler2D src;
                uniform sampler2D target;
                uniform float progress;

                float rand(vec2 co) {
                    return fract(sin(dot(co.xy ,vec2(12.9898,78.233))) * 43758.5453);
                }

                void main() {
                    // невеликий "шум" для спотворення
                    float strength = 0.1 * (1.0 - progress); // сила зменшується під кінець
                    vec2 distortedUV = vUV + vec2(
                        rand(vUV + progress) - 0.5,
                        rand(vUV * 2.0 - progress) - 0.5
                    ) * strength;

                    vec4 tex1 = texture2D(src, vUV);
                    vec4 tex2 = texture2D(target, distortedUV);

                    // плавний мікс
                    gl_FragColor = mix(tex1, tex2, progress);
                }
            `,
			vertexShader: `
                varying vec2 vUV;
                void main() {
                vUV = uv;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
            `,
		});
		AFRAME.registerComponent("offset-to-camera", {
			schema: { offset: { type: "number", default: 0.05 } }, // наскільки відсунути вперед
			init: function () {
				this.tick = AFRAME.utils.throttleTick(this.tick, 50, this); // оновлення не кожен кадр
			},
			tick: function () {
				const cam = this.el.sceneEl.camera;
				if (!cam) return;

				const objPos = new THREE.Vector3();
				const camPos = new THREE.Vector3();
				const dir = new THREE.Vector3();

				this.el.object3D.getWorldPosition(objPos);
				cam.getWorldPosition(camPos);

				dir.subVectors(camPos, objPos).normalize();

				// зміщуємо вперед до камери
				this.el.object3D.position.addScaledVector(dir, this.data.offset);
			},
		});

		AFRAME.sphereShader_inited = true;
	}

	// На скільки радіан нахиляється камера за свайп на всю висоту екрана (π/2 = 90°).
	// По горизонталі свайп на всю ширину дає 180°, але вертикаль робимо м'якшою:
	// нахил потрібен рідше, а пальцем легко зачепити його під час повороту.
	static get TOUCH_PITCH_PER_SCREEN() {
		return Math.PI / 2;
	}

	// Скільки пікселів пройде палець, перш ніж жест вирішить, горизонтальний він чи вертикальний.
	static get TOUCH_AXIS_THRESHOLD_PX() {
		return 10;
	}

	// Стала згладжування свайпу, мс: за цей час камера проходить ~63% решти повороту.
	// Більше — плавніше, але з помітнішою затримкою за пальцем.
	static get TOUCH_SMOOTHING_MS() {
		return 90;
	}

	// look-controls з A-Frame на дотик крутить лише вліво-вправо: вгору-вниз там
	// розраховано на гіроскоп, а він у нас вимкнений. Додаємо вертикальний свайп
	// (чутливість — TOUCH_PITCH_PER_SCREEN від висоти екрана) з межею ±90°, як у миші.
	// - Нахил змінює лише жест, що почався вертикально: при повороті вбік палець
	//   завжди трохи зміщується вгору-вниз, і горизонт інакше «плаває».
	// - Поворот від свайпу не ставиться одразу, а накопичується в touchPending і
	//   доходить до камери плавно в tick (easeTouchRotation): без ривків між
	//   touchmove і з м'якою зупинкою після того, як палець відпустили.
	// У режимі «рух телефона» нахил дає гіроскоп, і A-Frame додає до нього
	// pitchObject, тож там вертикальний свайп не працює, як і раніше.
	static enableTouchPitch(lookControls) {
		if (!lookControls || lookControls.touchPitchEnabled) return;
		const onTouchStart = lookControls.onTouchStart;
		const tick = lookControls.tick;
		lookControls.onTouchStart = function (evt) {
			if (onTouchStart) onTouchStart.call(this, evt);
			this.touchGesture = this.touchStarted ? { ...this.touchStart, axis: null } : null;
		};
		lookControls.onTouchMove = function (evt) {
			if (!this.touchStarted || !this.data.touchEnabled) return;
			const touch = evt.touches[0];
			const canvas = this.el.sceneEl.canvas;
			const width = canvas.clientWidth;
			const height = canvas.clientHeight || width;
			const direction = this.data.reverseTouchDrag ? 1 : -1;
			const gesture = this.touchGesture || (this.touchGesture = { ...this.touchStart, axis: null });
			if (!gesture.axis) {
				const dx = touch.pageX - gesture.x;
				const dy = touch.pageY - gesture.y;
				if (Math.hypot(dx, dy) >= SmartoTours.TOUCH_AXIS_THRESHOLD_PX) {
					gesture.axis = Math.abs(dy) > Math.abs(dx) ? "vertical" : "horizontal";
				}
			}
			const pending = this.touchPending || (this.touchPending = { yaw: 0, pitch: 0 });
			pending.yaw -= ((Math.PI * (touch.pageX - this.touchStart.x)) / width) * direction;
			if (gesture.axis === "vertical" && !this.data.magicWindowTrackingEnabled) {
				const deltaPitch = (SmartoTours.TOUCH_PITCH_PER_SCREEN * (touch.pageY - this.touchStart.y)) / height;
				// ціль тримаємо в межах ±90°, щоб біля межі камера одразу йшла назад
				const current = this.pitchObject.rotation.x;
				const target = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, current + pending.pitch - deltaPitch * direction));
				pending.pitch = target - current;
			}
			this.touchStart = { x: touch.pageX, y: touch.pageY };
		};
		lookControls.tick = function (time, delta) {
			SmartoTours.easeTouchRotation(this, delta);
			if (tick) tick.call(this, time, delta);
		};
		lookControls.touchPitchEnabled = true;
	}

	// Переносить у камеру частину накопиченого від свайпу повороту, пропорційну часу кадру.
	static easeTouchRotation(controls, delta) {
		const pending = controls.touchPending;
		if (!pending || (!pending.yaw && !pending.pitch)) return;
		const step = 1 - Math.exp(-Math.max(0, delta || 16) / SmartoTours.TOUCH_SMOOTHING_MS);
		const yaw = pending.yaw * step;
		const pitch = pending.pitch * step;
		controls.yawObject.rotation.y += yaw;
		controls.pitchObject.rotation.x = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, controls.pitchObject.rotation.x + pitch));
		pending.yaw = Math.abs(pending.yaw - yaw) < 1e-5 ? 0 : pending.yaw - yaw;
		pending.pitch = Math.abs(pending.pitch - pitch) < 1e-5 ? 0 : pending.pitch - pitch;
	}

	registerLaserEventsComponent() {
		AFRAME.registerComponent("laser-events", {
			init: function () {
				// this.el посилається на <a-entity>
				this.el.addEventListener("triggerdown", function (evt) {
					console.log("Триггер натиснуто!", evt);
				});

				this.el.addEventListener("raycaster-intersection", function (evt) {
					this.$hotspots.forEach((el) => {
						// el.remove();
					});
				});
			},
		});
	}

	registerHtmlProjectorComponent() {
		AFRAME.registerComponent("html-projector", {
			schema: { element: { type: "selector" } },
			init() {
				this._vec3 = new THREE.Vector3();
				this._vec4 = new THREE.Vector4();
				this._cam = null;
				this._canvasSize = { w: 0, h: 0 };
				const sceneEl = this.el.sceneEl;

				this._scene = sceneEl;
				this._onSceneLoaded = this._afterSceneLoaded.bind(this);
				this._onResize = this._updateCanvasSize.bind(this);
				if (sceneEl.hasLoaded) this._onSceneLoaded();
				else sceneEl.addEventListener("loaded", this._onSceneLoaded, { once: true });
				window.addEventListener("resize", this._onResize);
			},
			remove() {
				this._scene.removeEventListener("loaded", this._onSceneLoaded);
				window.removeEventListener("resize", this._onResize);
			},
			_afterSceneLoaded() {
				const sceneEl = this.el.sceneEl;
				this._cam = sceneEl.camera;
				this._updateCanvasSize();
			},
			_updateCanvasSize() {
				const canvas = this.el.sceneEl && this.el.sceneEl.canvas;
				if (!canvas) return;
				this._canvasSize.w = canvas.clientWidth;
				this._canvasSize.h = canvas.clientHeight;
			},
			_isBehindCamera(worldPos) {
				// Переносимо в простір камери
				const cam = this._cam;
				if (!cam) return true;
				const m = cam.matrixWorldInverse;
				this._vec4.set(worldPos.x, worldPos.y, worldPos.z, 1);
				this._vec4.applyMatrix4(m);
				return this._vec4.z > 0; // Позитивне Z у просторі камери — позаду
			},
			tick() {
				const htmlEl = this.data.element;

				if (!htmlEl?.isConnected || !this._cam) return;

				this.el.object3D.getWorldPosition(this._vec3);

				const hidden = this._isBehindCamera(this._vec3);
				if (hidden !== this._hidden) {
					htmlEl.classList.toggle("hidden", hidden);
					this._hidden = hidden;
				}
				if (hidden) return;

				// Проєкція
				this._vec3.project(this._cam);
				const x = (this._vec3.x * 0.5 + 0.5) * this._canvasSize.w;
				const y = (-this._vec3.y * 0.5 + 0.5) * this._canvasSize.h;

				if (x === this._x && y === this._y) return;
				this._x = x;
				this._y = y;
				htmlEl.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
			},
		});
	}

	sphericalToCartesian(theta, phi) {
		const x = this.SPHERE_RADIUS * Math.sin(phi) * Math.sin(theta);
		const y = this.SPHERE_RADIUS * Math.cos(phi);
		const z = this.SPHERE_RADIUS * Math.sin(phi) * Math.cos(theta);

		return { x, y, z };
	}

	insertUrlParam() {
		const url = new URL(window.location);
		url.searchParams.set("scene", this.currentSceneId);
		window.history.replaceState({}, "", url);
	}

	getUrlParam(key = "scene") {
		const urlParams = new URLSearchParams(window.location.search);
		return urlParams.get(key);
	}

	getInfoHotspotTranslation(key) {
		if (!Array.isArray(this.infoHotspotTranslations)) return key;
		const translationObj = this.infoHotspotTranslations.find((el) => el.info_hotspot_key === key);
		if (!translationObj) return key;
		return translationObj.info_hotspot_text || key;
	}

	getInfoHotspotImage(key) {
		if (!Array.isArray(this.infoHotspotTranslations)) return null;
		const translationObj = this.infoHotspotTranslations.find((el) => el.info_hotspot_key === key);
		if (!translationObj) return null;
		return translationObj.info_hotspot_img || null;
	}

	getInfoHotspotIconSize(key) {
		if (!Array.isArray(this.infoHotspotTranslations)) return null;
		const translationObj = this.infoHotspotTranslations.find((el) => el.info_hotspot_key === key);
		if (!translationObj) return null;
		return translationObj.info_hotspot_size || null;
	}

	getInfoHotspotObjectByKey(key) {
		if (!Array.isArray(this.infoHotspotTranslations)) return null;
		const translationObj = this.infoHotspotTranslations.find((el) => el.info_hotspot_key === key);
		if (!translationObj) return null;
		return translationObj || null;
	}

	initAccelerometer() {
		this.toggleAccelerometer = this.$container.querySelector(".s3d-smarto-tours__accelerometer-toggle");
		if (!isMobileDevice()) {
			this.toggleAccelerometer.style.display = "none";
		} else {
			this.checkDeviceOrientationSupport();
		}
	}

	toggleDeviceOrientation() {
		this.isAccelerometerActive = !this.isAccelerometerActive;

		if (this.isAccelerometerActive) {
			// нахил від свайпу інакше додасться до гіроскопа і горизонт «з'їде»
			const lookControls = this.$camera.components["look-controls"];
			if (lookControls?.pitchObject) lookControls.pitchObject.rotation.x = 0;
			if (lookControls?.touchPending) lookControls.touchPending.pitch = 0;
			this.$camera.setAttribute("look-controls", {
				magicWindowTrackingEnabled: true,
				touchEnabled: true,
				mouseEnabled: true,
			});
			this.toggleAccelerometer.querySelector(".vr-option-text").textContent = this.i18n.t("SmartoTours.motion_view");
			this.$container.querySelector("[data-accelerometer-toggle]").checked = true;
			Toastify({
				text: this.i18n.t("SmartoTours.use_phone_motion"),
				duration: 3000,
				close: false,
				gravity: "top",
				position: "center",
				style: {
					background: "var(--color-brand-800)",
					color: "#fff",
					fontSize: "16px",
				},
			}).showToast();
		} else {
			this.$camera.setAttribute("look-controls", {
				magicWindowTrackingEnabled: false,
				touchEnabled: true,
				mouseEnabled: true,
			});
			// toggleAccelerometer.classList.remove('active');
			this.toggleAccelerometer.querySelector(".vr-option-text").textContent = this.i18n.t("SmartoTours.motion_view");
			this.$container.querySelector("[data-accelerometer-toggle]").checked = false;
		}
	}
	checkDeviceOrientationSupport() {
		const toggleAccelerometer = this.toggleAccelerometer;
		let isAccelerometerActive = this.isAccelerometerActive;
		const that = this;
		if (window.DeviceOrientationEvent) {
			// iOS 13+ requires permission request
			if (typeof DeviceOrientationEvent.requestPermission === "function") {
				toggleAccelerometer.querySelector(".vr-option-text").textContent = that.i18n.t("SmartoTours.motion_view");
				toggleAccelerometer.classList.add("request");
				toggleAccelerometer.classList.remove("active");

				toggleAccelerometer.addEventListener("click", function () {
					if (!toggleAccelerometer.hasPermissionRequested) {
						DeviceOrientationEvent.requestPermission()
							.then((response) => {
								if (that.lifecycle.signal.aborted) return;
								if (response === "granted") {
									toggleAccelerometer.querySelector(".vr-option-text").textContent = that.i18n.t("SmartoTours.motion_view");
									toggleAccelerometer.classList.add("active");
									toggleAccelerometer.classList.remove("request");
									this.isAccelerometerActive = true;
								} else {
									toggleAccelerometer.querySelector(".vr-option-text").textContent = "Відхилено";
									toggleAccelerometer.classList.remove("active");
									toggleAccelerometer.classList.remove("request");
									this.isAccelerometerActive = false;
								}
								toggleAccelerometer.hasPermissionRequested = true;
								that.toggleDeviceOrientation();
							})
							.catch((error) => {
								if (that.lifecycle.signal.aborted) return;
								console.error("Motion permission error:", error);
								toggleAccelerometer.querySelector(".vr-option-text").textContent = "Помилка";
								toggleAccelerometer.classList.remove("request");
								toggleAccelerometer.classList.remove("active");
								that.toggleDeviceOrientation();
							});
					} else {
						that.toggleDeviceOrientation();
					}
				}, { signal: this.lifecycle.signal });
			} else {
				toggleAccelerometer.addEventListener("click", this.toggleDeviceOrientation.bind(this), { signal: this.lifecycle.signal });
				toggleAccelerometer.querySelector(".vr-option-text").textContent = this.i18n.t("SmartoTours.motion_view");
			}
		} else {
			toggleAccelerometer.querySelector(".vr-option-text").textContent = "Недоступно";
			toggleAccelerometer.disabled = true;
			toggleAccelerometer.classList.remove("active");
			this.isAccelerometerActive = false;
		}
	}
}
