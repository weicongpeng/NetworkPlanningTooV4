/** 头像超限自动压缩：WebView Canvas 居中方形裁剪 + 逐级缩放/JPEG 质量，压到 256KB 内。 */
import React, { useEffect, useRef } from 'react';
import { View, StyleSheet } from 'react-native';
import { WebView } from 'react-native-webview';

import type { AvatarImageData } from '../../services/imAttachment';

const MAX_BYTES = 256 * 1024;

const COMPRESS_HTML = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:#fff}canvas{display:none}</style></head><body><canvas id="c"></canvas><script>
const canvas=document.getElementById('c'),ctx=canvas.getContext('2d');
const img=new Image();
function byteLength(base64){return Math.floor(base64.length*3/4);}
function encode(size,quality){
 canvas.width=size;canvas.height=size;
 const side=Math.min(img.width,img.height);
 const sx=(img.width-side)/2,sy=(img.height-side)/2;
 ctx.fillStyle='#FFFFFF';ctx.fillRect(0,0,size,size);
 ctx.drawImage(img,sx,sy,side,side,0,0,size,size);
 return canvas.toDataURL('image/jpeg',quality).split(',')[1];
}
function done(payload){window.ReactNativeWebView.postMessage(JSON.stringify(payload));}
img.onload=()=>{
 try{
  const sizes=[320,256,192,128],qualities=[0.82,0.7,0.58,0.45];
  let result='',bytes=0;
  for(const size of sizes){
   for(const quality of qualities){
    result=encode(size,quality);bytes=byteLength(result);
    if(bytes<=__MAX_BYTES__)break;
   }
   if(bytes<=__MAX_BYTES__)break;
  }
  if(bytes>__MAX_BYTES__){done({ok:false,error:'压缩后仍超过 256KB，请更换图片'});return;}
  done({ok:true,data:result,bytes});
 }catch(e){done({ok:false,error:e?.message||'图片压缩失败'});}
};
img.onerror=()=>done({ok:false,error:'图片解码失败'});
img.src="__IMAGE__";
</script></body></html>`.split('__MAX_BYTES__').join(String(MAX_BYTES));

interface Props {
  source: AvatarImageData | null
  onDone: (data: string) => void
  onError: (message: string) => void
}

export default function AvatarCompressor({ source, onDone, onError }: Props) {
  const settledRef = useRef(false);

  useEffect(() => { settledRef.current = false; }, [source]);

  if (!source) return null;

  const html = COMPRESS_HTML.replace(
    '__IMAGE__',
    `data:${source.mime};base64,${source.base64}`,
  );

  return (
    <View style={styles.hidden} pointerEvents="none" collapsable={false}>
      <WebView
        source={{ html }}
        style={styles.webview}
        javaScriptEnabled
        onMessage={(event) => {
          if (settledRef.current) return;
          settledRef.current = true;
          try {
            const payload = JSON.parse(event.nativeEvent.data);
            if (payload?.ok && payload.data) onDone(`data:image/jpeg;base64,${payload.data}`);
            else onError(payload?.error || '图片压缩失败');
          } catch {
            onError('图片压缩结果解析失败');
          }
        }}
        onError={() => {
          if (settledRef.current) return;
          settledRef.current = true;
          onError('图片压缩组件加载失败');
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  hidden: { position: 'absolute', width: 1, height: 1, opacity: 0 },
  webview: { width: 1, height: 1, backgroundColor: 'transparent' },
});
