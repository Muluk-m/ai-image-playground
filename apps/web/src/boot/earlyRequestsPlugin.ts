import { EARLY_REQUESTS_KEY, LAST_USER_KEY } from './constants'

// vite.config 直接加载本文件，解析不了 @image-playground/shared；与那边同名常量一致，由测试比对。
export const OAUTH_SESSION_QUERY_PARAM = 'auth_session'
export const USER_SESSION_HINT_COOKIE = 'image_playground_signed_in'

/** 自包含脚本，不经过转译：语法保持在 Chrome 80 能解析的范围内。 */
export const EARLY_REQUESTS_SCRIPT = `(function(){try{
  var early=window.${EARLY_REQUESTS_KEY}={};
  // 此刻 polyfills 还没加载，旧内核没有 AbortSignal.timeout，自己计时。
  var limit=function(ms){var controller=new AbortController();setTimeout(function(){controller.abort()},ms);return controller};
  var mark=function(){try{return localStorage.getItem(${JSON.stringify(LAST_USER_KEY)})}catch(e){return null}};
  var probe=function(remembered){
    if(new URLSearchParams(location.search).get(${JSON.stringify(OAUTH_SESSION_QUERY_PARAM)})==='1')return true;
    try{if(document.cookie.split(';').some(function(part){var pair=part.trim().split('=');return pair[0]===${JSON.stringify(USER_SESSION_HINT_COOKIE)}&&Boolean(pair[1])}))return true}catch(e){}
    try{var id=JSON.parse(remembered);return typeof id==='string'&&id.length>0}catch(e){return false}
  };
  var exact=function(value){return typeof value==='string'&&/^https?:/.test(value)&&new URL(value).origin===value};
  var start=function(result){
    if(!result.ok)return;
    var bff=JSON.parse(result.body).bff;
    if(!bff||bff.enabled!==true||typeof bff.baseUrl!=='string')return;
    var origins=bff.baseUrlsByOrigin;
    // 正式解析会规范化并校验每一条映射；有任何一条不是规范写法就不猜地址，交给正式请求。
    if(origins!==undefined&&(typeof origins!=='object'||origins===null||Array.isArray(origins)||!Object.keys(origins).every(function(key){return exact(key)&&exact(origins[key])})))return;
    var scoped=origins&&origins[location.origin];
    var base=early.base=(scoped||bff.baseUrl).replace(/\\/+$/,'');
    var manifest=limit(30000);
    var capabilities=fetch(base+'/api/capabilities',{cache:'no-store',signal:manifest.signal});
    capabilities.catch(function(){});
    early.capabilities={response:capabilities,cancel:function(){manifest.abort()}};
    var remembered=mark();
    if(!probe(remembered))return;
    var response=fetch(base+'/api/auth/me',{credentials:'include',headers:{accept:'application/json'},signal:limit(15000).signal});
    response.catch(function(){});
    early.user={response:response,at:Date.now(),mark:remembered};
  };
  early.config=fetch('/runtime-config.json',{cache:'no-store',signal:limit(5000).signal}).then(function(response){
    return response.text().then(function(body){
      var result={ok:response.ok,status:response.status,body:body};
      try{start(result)}catch(e){}
      return result;
    });
  });
  early.config.catch(function(){});
}catch(e){}})()`

export function earlyRequestsPlugin() {
  return {
    name: 'early-requests',
    transformIndexHtml(html: string) {
      // 只有带启动闪屏的工作台入口走这条启动链。
      if (!html.includes('id="boot"')) return
      return [
        {
          tag: 'script',
          attrs: { id: 'early-requests' },
          children: EARLY_REQUESTS_SCRIPT,
          injectTo: 'head-prepend' as const,
        },
      ]
    },
  }
}
