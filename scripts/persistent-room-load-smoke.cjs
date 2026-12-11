/* Thirty real application clients on a disposable LOCAL API, with E2EE enabled.
 * Synthetic camera/microphone sources; validates decoded media, not physical devices.
 * Requires the same loopback fixture as persistent-room-smoke.cjs. */
const {chromium, expect} = require('../frontend/node_modules/@playwright/test');
const {api, login, uiBase, output} = require('./encryption-smoke-utils.cjs');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const viewportHeight=Number(process.env.KVA_LOAD_HEIGHT||600);
assert(Number.isInteger(viewportHeight)&&viewportHeight>=480&&viewportHeight<=1000);
const talkers=Number(process.env.KVA_LOAD_TALKERS||30);
assert(Number.isInteger(talkers)&&talkers>=1&&talkers<=30);

(async () => {
  const session = await login(0);
  const old = await api('/rooms/start', session.access_token, {});
  await api('/rooms/control', old.token, {action:'end'});
  const ticket = await api('/rooms/start', session.access_token, {});
  const url = uiBase + '/room/' + ticket.invite;
  const browsers = [], clients = [], failures = [];
  let active=Array.from({length:talkers},(_,i)=>i);
  const report = {participants:30, camera:'synthetic 320x180@8', viewport:`393x${viewportHeight}, paged gallery`,
    encrypted:true, simultaneousTalkers:talkers, checkpoints:[], steps:[], transportErrors:[]};
  const save = () => fs.writeFileSync(path.join(output,'persistent-room-load-result.json'),JSON.stringify(report,null,2));
  async function create(index) {
    const context = await browsers[Math.floor(index/10)].newContext({viewport:{width:393,height:viewportHeight}});
    await context.addInitScript(({index,active}) => {
      window.loadPeers=[]; window.loadSources=[]; window.loadProbes=new Map(); window.loadFrames=new Map();
      window.loadActive=active;
      window.setLoadSpeakers=active=>{window.loadActive=active;for(const item of window.loadSources)if(item.gain)item.gain.gain.value=active.includes(index)?1:0;};
      const Native=RTCPeerConnection;
      window.RTCPeerConnection=class extends Native {constructor(...args){super(...args);window.loadPeers.push(this)}};
      const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=async constraints=>{
        const tracks=[];
        if(constraints.audio){
          const audio=new AudioContext();await audio.resume();const source=audio.createOscillator(),dest=audio.createMediaStreamDestination(),gain=audio.createGain();
          gain.gain.value=window.loadActive.includes(index)?1:0;source.frequency.value=240+index*13;source.connect(gain);gain.connect(dest);source.start();
          window.loadSources.push({audio,source,dest,gain});tracks.push(...dest.stream.getAudioTracks());
        }
        if(constraints.video){
          const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;const draw=canvas.getContext('2d');let frame=0;
          const paint=()=>{draw.fillStyle=`hsl(${index*12},30%,30%)`;draw.fillRect(0,0,320,180);draw.fillStyle='#fff';draw.font='24px sans-serif';draw.fillText(`Client ${index} / ${frame++}`,10,60);};
          paint();const timer=setInterval(paint,125),stream=canvas.captureStream(8);
          window.loadSources.push({canvas,timer,stream});tracks.push(...stream.getVideoTracks());
        }
        return tracks.length?new MediaStream(tracks):gum(constraints);
      };
      navigator.mediaDevices.getDisplayMedia=async()=>window.loadSources.find(source=>source.canvas).canvas.captureStream(8);
      window.loadStats=async()=>{
        window.loadAudio ||= new AudioContext();const audio=window.loadAudio;if(audio.state==='suspended')await audio.resume();
        if(!window.loadSink){window.loadSink=audio.createGain();window.loadSink.gain.value=0;window.loadSink.connect(audio.destination);}
        let pcm=0;
        const tracks=window.loadPeers.filter(pc=>pc.connectionState==='connected').flatMap(pc=>pc.getReceivers()).map(r=>r.track).filter(t=>t.kind==='audio'&&t.readyState==='live');
        for(const track of tracks){
          if(!window.loadProbes.has(track.id)){const source=audio.createMediaStreamSource(new MediaStream([track])),analyser=audio.createAnalyser();analyser.fftSize=512;source.connect(analyser);analyser.connect(window.loadSink);window.loadProbes.set(track.id,{source,analyser});}
          const {analyser}=window.loadProbes.get(track.id),data=new Float32Array(512);analyser.getFloatTimeDomainData(data);if(data.some(v=>Math.abs(v)>.002))pcm++;
        }
        const live=new Set(tracks.map(t=>t.id));for(const [id,p] of window.loadProbes)if(!live.has(id)){p.source.disconnect();p.analyser.disconnect();window.loadProbes.delete(id);}
        let decoded=0,moving=0,remoteDecoded=0;const videos=[...document.querySelectorAll('.participant-tile video')];
        for(const video of videos){const id=video.closest('[data-person-id]').dataset.personId,frames=video.getVideoPlaybackQuality().totalVideoFrames;
          if(video.videoWidth&&frames){decoded++;if(!video.closest('.participant-tile').textContent.includes('· Вы'))remoteDecoded++;}
          if(frames>(window.loadFrames.get(id)||0))moving++;window.loadFrames.set(id,frames);}
        const screen=document.querySelector('.presentation video');
        return {pcm,audioTracks:tracks.length,videos:videos.length,tiles:document.querySelectorAll('.participant-tile').length,decoded,remoteDecoded,moving,
          screenDecoded:!!(screen?.videoWidth&&screen.getVideoPlaybackQuality().totalVideoFrames),
          participants:Number(document.querySelector('.scene-count')?.textContent?.trim()),secure:!!document.querySelector('app-call-encryption [data-phase="secure"]'),
          encryption:document.querySelector('app-call-encryption')?.textContent?.trim().slice(0,200),
          alert:[...document.querySelectorAll('[role="alert"]')].map(e=>e.textContent).join(' ').slice(0,200)};
      };
    },{index,active});
    if(index===0)await context.addInitScript(s=>localStorage.setItem('tescord.session',JSON.stringify(s)),session);
    const page=await context.newPage();page.on('pageerror',e=>failures.push({index,error:e.message}));
    const safePath=url=>new URL(url).pathname.replace(/(\/rooms?\/)(invite\/)?[^/]+$/, '$1[redacted]');
    page.on('requestfailed',request=>report.transportErrors.push({index,path:safePath(request.url()),error:request.failure()?.errorText}));
    page.on('response',response=>{if(response.status()>=400)report.transportErrors.push({index,path:safePath(response.url()),status:response.status()});});
    await page.goto(index===0?uiBase+'/my-room':url);
    if(index===0)await page.getByRole('button',{name:'Начать / вернуться во встречу',exact:true}).click();
    else {await page.getByLabel('Ваше имя').fill('Load '+index);await page.getByRole('button',{name:'Присоединиться',exact:true}).click();}
    await expect(page.locator('.meeting-toolbar')).toBeVisible({timeout:30000});
    return {context,page,index};
  }
  async function rows(){return Promise.all(clients.map(async c=>({index:c.index,...await c.page.evaluate(()=>window.loadStats())})));}
  async function settle(label,media=true,screen=false){
    const deadline=Date.now()+180000;let latest=[],logged=0;
    while(Date.now()<deadline){
      latest=await rows();
      if(latest.some(r=>r.alert.includes('Failed to fetch'))){report.failedClients=latest;save();throw Error(label+': a client failed an initialization request');}
      if(latest.every(r=>r.secure&&r.participants===30&&(!media||(r.pcm===active.filter(index=>index!==r.index).length&&r.tiles>=(screen?1:4)&&r.videos===r.tiles&&r.decoded===r.videos&&r.remoteDecoded>=Math.max(1,r.tiles-1)&&r.screenDecoded===screen))))return latest;
      if(Date.now()-logged>15000){console.log(JSON.stringify({stage:label,secure:latest.filter(r=>r.secure).length,pcmPaths:latest.reduce((n,r)=>n+r.pcm,0),decoded:latest.reduce((n,r)=>n+r.decoded,0)}));logged=Date.now();}
      await sleep(2500);
    }
    report.failedClients=latest;save();throw Error(label+': clients did not converge');
  }
  try{
    save();
    const started=Date.now();
    for(let i=0;i<3;i++)browsers.push(await chromium.launch({headless:true,args:['--autoplay-policy=no-user-gesture-required','--use-fake-ui-for-media-stream','--disable-background-timer-throttling','--disable-renderer-backgrounding','--mute-audio']}));
    for(let i=0;i<30;i++){clients.push(await create(i));if((i+1)%5===0)console.log('Application clients joined:',i+1);}
    await settle('Initial encrypted roster',false);report.protectedJoinSeconds=Math.round((Date.now()-started)/1000);report.steps.push('30 real clients agree on the protected roster');console.log('Encrypted roster ready');
    const mediaStarted=Date.now();
    for(const c of clients){await c.page.getByRole('button',{name:'Включить микрофон',exact:true}).click();await c.page.getByRole('button',{name:'Включить камеру',exact:true}).click();}
    await settle('Initial media');report.mediaWarmupSeconds=Math.round((Date.now()-mediaStarted)/1000);
    for(let n=0;n<Math.max(6,Math.ceil(30/talkers));n++){
      active=Array.from({length:talkers},(_,i)=>(n*talkers+i)%30);
      await Promise.all(clients.map(c=>c.page.evaluate(active=>window.setLoadSpeakers(active),active)));
      await sleep(10000);const current=await settle('Media checkpoint');
      assert(current.every(r=>r.moving===r.videos),'Visible camera frames froze');
      const checkpoint={speakers:active,pcmPaths:current.reduce((n,r)=>n+r.pcm,0),decoded:current.reduce((n,r)=>n+r.decoded,0),remoteDecoded:current.reduce((n,r)=>n+r.remoteDecoded,0),clients:current.length};
      report.checkpoints.push(checkpoint);save();console.log(JSON.stringify(checkpoint));
    }
    await clients[0].page.setViewportSize({width:1024,height:800});
    await clients[0].page.getByRole('button',{name:'Показать экран',exact:true}).click();
    const shared=await settle('Encrypted screen and voice',true,true);
    report.screenReceivers=shared.slice(1).filter(r=>r.screenDecoded).length;
    await clients[0].page.getByRole('button',{name:'Остановить показ',exact:true}).click();
    await clients[0].page.setViewportSize({width:393,height:viewportHeight});
    await settle('Screen stopped');report.steps.push(`encrypted screen decodes at all 29 receivers while ${talkers*29} active audio paths continue`);
    const rejoinStarted=Date.now();
    await clients[29].context.close();clients[29]=await create(29);
    await clients[29].page.getByRole('button',{name:'Включить микрофон',exact:true}).click();
    await clients[29].page.getByRole('button',{name:'Включить камеру',exact:true}).click();
    await settle('Abrupt exit and return');report.rejoinRecoverySeconds=Math.round((Date.now()-rejoinStarted)/1000);report.steps.push(`abrupt leave/rejoin rekeys all 30 clients and restores ${talkers*29} active audio paths`);
    assert.deepEqual(failures,[]);report.success=true;save();console.log('PASS: encrypted 30-client application media and rejoin');
  }catch(error){report.success=false;report.error=error.message;report.pageErrors=failures;save();throw error;}
  finally{await Promise.allSettled(browsers.map(b=>b.close()));}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
