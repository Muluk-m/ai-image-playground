import { EARLY_REQUESTS_KEY, LAST_USER_KEY } from './constants'

// vite.config 直接加载本文件，解析不了 @image-playground/shared；与那边同名常量一致，由测试比对。
export const OAUTH_SESSION_QUERY_PARAM = 'auth_session'
export const USER_SESSION_HINT_COOKIE = 'image_playground_signed_in'

/** 自包含脚本，不经过转译：语法保持在 Chrome 80 能解析的范围内。 */
export const EARLY_REQUESTS_SCRIPT = `(function(){try{
  var early=window.${EARLY_REQUESTS_KEY}={};
  var limit=function(ms){return AbortSignal.timeout?AbortSignal.timeout(ms):undefined};
  var mark=function(){try{return localStorage.getItem(${JSON.stringify(LAST_USER_KEY)})}catch(e){return null}};
  var probe=function(remembered){
    if(new URLSearchParams(location.search).get(${JSON.stringify(OAUTH_SESSION_QUERY_PARAM)})==='1')return true;
    try{if(document.cookie.split(';').some(function(part){var pair=part.trim().split('=');return pair[0]===${JSON.stringify(USER_SESSION_HINT_COOKIE)}&&Boolean(pair[1])}))return true}catch(e){}
    try{var id=JSON.parse(remembered);return typeof id==='string'&&id.length>0}catch(e){return false}
  };
  var start=function(result){
    if(!result.ok)return;
    var bff=JSON.parse(result.body).bff;
    if(!bff||bff.enabled!==true||typeof bff.baseUrl!=='string')return;
    var scoped=bff.baseUrlsByOrigin&&bff.baseUrlsByOrigin[location.origin];
    var base=early.base=(scoped||bff.baseUrl).replace(/\\/+$/,'');
    early.capabilities=fetch(base+'/api/capabilities',{cache:'no-store'});
    early.capabilities.catch(function(){});
    var remembered=mark();
    if(!probe(remembered))return;
    var response=fetch(base+'/api/auth/me',{credentials:'include',headers:{accept:'application/json'},signal:limit(15000)});
    response.catch(function(){});
    early.user={response:response,at:Date.now(),mark:remembered};
  };
  early.config=fetch('/runtime-config.json',{cache:'no-store',signal:limit(5000)}).then(function(response){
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
