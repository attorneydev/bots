// Step 1 values + the CreepJS "like headless" sub-signals, measured by hand (main world; appends and removes one probe element on about:blank, otherwise read-only).
export default async (p) => p.evalMain(`(async()=>{const c=document.createElement('canvas');const gl=c.getContext('webgl');const e=gl.getExtension('WEBGL_debug_renderer_info');
const perm=await navigator.permissions.query({name:'notifications'}).then(r=>r.state).catch(()=>'err');
const d=document.createElement('div');d.style.color='ActiveText';document.body.appendChild(d);const act=getComputedStyle(d).color;d.remove();
const like={noChrome:!window.chrome,hasPermissionsBug:Notification.permission==='denied'&&perm==='prompt',noPlugins:navigator.plugins.length===0,noMimeTypes:navigator.mimeTypes.length===0,
notificationIsDenied:Notification.permission==='denied',hasKnownBgColor:act==='rgb(255, 0, 0)',prefersLightColor:matchMedia('(prefers-color-scheme: light)').matches,
uaDataIsBlank:!(navigator.userAgentData&&navigator.userAgentData.platform),pdfIsDisabled:navigator.pdfViewerEnabled===false,
noTaskbar:screen.height===screen.availHeight&&screen.width===screen.availWidth,
hasVvpScreenRes:(innerWidth===screen.width&&outerHeight===screen.height)||(visualViewport.width===screen.width&&visualViewport.height===screen.height),
hasSwiftShader:/SwiftShader/.test(gl.getParameter(e.UNMASKED_RENDERER_WEBGL)),noWebShare:!('share' in navigator)||!('canShare' in navigator),
noContentIndex:!('ContentIndex' in window),noContactsManager:!('ContactsManager' in window),noDownlinkMax:!('downlinkMax' in (navigator.connection||{}))};
return {webdriver:navigator.webdriver, ua:navigator.userAgent, renderer:gl.getParameter(e.UNMASKED_RENDERER_WEBGL), vendor:gl.getParameter(e.UNMASKED_VENDOR_WEBGL),
screen:[screen.width,screen.height], avail:[screen.availWidth,screen.availHeight], inner:[innerWidth,innerHeight], outer:[outerWidth,outerHeight], tz:Intl.DateTimeFormat().resolvedOptions().timeZone,
lang:navigator.language, langs:navigator.languages, plugins:navigator.plugins.length, hc:navigator.hardwareConcurrency, likeHeadlessTrue:Object.keys(like).filter(k=>like[k]), likeHeadlessCount:Object.values(like).filter(Boolean).length+'/'+Object.keys(like).length}})()`);
