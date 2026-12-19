/** 图片标注：双指缩放、画圈/尖头箭头/文字、撤销重做、颜色选择、就地文字输入。 */
import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TextInput, Modal, TouchableOpacity, ActivityIndicator, Alert, StyleSheet, LayoutChangeEvent, Keyboard,
} from 'react-native';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { WebView } from 'react-native-webview';

import { resolveImageUri } from '../../services/imAttachment';
import type { ImMessage, PendingAttachment } from '../../types/im';
import type { ImColors } from './colors';

const EDITOR_HTML = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%;background:#000;display:flex;align-items:center;justify-content:center;overflow:hidden}
#viewport{transform-origin:center center}
canvas{display:block;max-width:100%;max-height:100%;width:auto;height:auto;touch-action:none}</style></head>
<body><div id="viewport"><canvas id="c"></canvas></div><script>
const viewport=document.getElementById('viewport'),canvas=document.getElementById('c'),ctx=canvas.getContext('2d');
const img=new Image();
img.onload=()=>{
 var w=img.width,h=img.height,max=2048;
 if(Math.max(w,h)>max){var r=max/Math.max(w,h);w=Math.round(w*r);h=Math.round(h*r);}
 canvas.width=w;canvas.height=h;ctx.drawImage(img,0,0,w,h);scale=1;panX=0;panY=0;applyScale();pushHistory();
};
img.src="__IMAGE__";
const snap=document.createElement('canvas'),snapCtx=snap.getContext('2d');
let scale=1,startScale=1,startDist=0,pinching=false,drawing=false,last=null,arrowStart=null,tapStart=null;
let panX=0,panY=0,startPanX=0,startPanY=0,panStart=null;
let tool='pen',color='#FF3B30',history=[],historyIndex=-1;
function setTool(t){tool=t;}
function setColor(c){color=c;}
function snapshot(){var s=document.createElement('canvas');s.width=canvas.width;s.height=canvas.height;s.getContext('2d').drawImage(canvas,0,0);return s;}
function pushHistory(){history=history.slice(0,historyIndex+1);history.push(snapshot());historyIndex=history.length-1;}
function restore(){if(historyIndex<0)return;ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(history[historyIndex],0,0);}
function undo(){if(historyIndex<=0)return;historyIndex--;restore();}
function redo(){if(historyIndex>=history.length-1)return;historyIndex++;restore();}
function applyScale(){viewport.style.transform='translate('+panX+'px,'+panY+'px) scale('+scale+')';}
function dist(t){return Math.hypot(t[0].clientX-t[1].clientX,t[0].clientY-t[1].clientY);}
function point(e){const r=canvas.getBoundingClientRect(),t=e.touches[0];const rawX=(t.clientX-r.left)*canvas.width/r.width,rawY=(t.clientY-r.top)*canvas.height/r.height;return{x:Math.max(0,Math.min(canvas.width,rawX)),y:Math.max(0,Math.min(canvas.height,rawY))};}
function drawArrow(a,b){
 const angle=Math.atan2(b.y-a.y,b.x-a.x),head=Math.max(18,canvas.width/48);
 ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=Math.max(4,canvas.width/180);ctx.lineCap='butt';
 const endX=b.x-head*0.7*Math.cos(angle),endY=b.y-head*0.7*Math.sin(angle);
 ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.lineTo(endX,endY);ctx.stroke();
 ctx.beginPath();ctx.moveTo(b.x,b.y);
 ctx.lineTo(b.x-head*Math.cos(angle-0.45),b.y-head*Math.sin(angle-0.45));
 ctx.lineTo(b.x-head*Math.cos(angle+0.45),b.y-head*Math.sin(angle+0.45));
 ctx.closePath();ctx.fill();
}
function drawShape(a,b){
 const x=Math.min(a.x,b.x),y=Math.min(a.y,b.y),w=Math.abs(b.x-a.x),h=Math.abs(b.y-a.y);
 ctx.strokeStyle=color;ctx.lineWidth=Math.max(4,canvas.width/180);ctx.lineJoin='round';
 if(tool==='rect'){ctx.strokeRect(x,y,w,h);}
 else{ctx.beginPath();ctx.ellipse(x+w/2,y+h/2,Math.max(1,w/2),Math.max(1,h/2),0,0,Math.PI*2);ctx.stroke();}
}
const mosaicCanvas=document.createElement('canvas'),mosaicCtx=mosaicCanvas.getContext('2d');
const MOSAIC_BLOCK=16;
function applyMosaic(p){
 const radius=Math.max(20,canvas.width/50);
 const x=Math.max(0,Math.floor(p.x-radius)),y=Math.max(0,Math.floor(p.y-radius));
 const w=Math.min(canvas.width-x,Math.ceil(radius*2)),h=Math.min(canvas.height-y,Math.ceil(radius*2));
 if(w<=0||h<=0)return;
 const cols=Math.max(1,Math.round(w/MOSAIC_BLOCK)),rows=Math.max(1,Math.round(h/MOSAIC_BLOCK));
 mosaicCanvas.width=cols;mosaicCanvas.height=rows;
 mosaicCtx.imageSmoothingEnabled=false;
 mosaicCtx.clearRect(0,0,cols,rows);
 mosaicCtx.drawImage(canvas,x,y,w,h,0,0,cols,rows);
 ctx.save();ctx.imageSmoothingEnabled=false;ctx.drawImage(mosaicCanvas,0,0,cols,rows,x,y,w,h);ctx.restore();
}
document.addEventListener('touchstart',e=>{
 if(e.touches.length>=2){pinching=true;drawing=false;panStart=null;tapStart=null;startDist=dist(e.touches);startScale=scale;return;}
 if(pinching)return;
 if(tool==='text'){tapStart={clientX:e.touches[0].clientX,clientY:e.touches[0].clientY};return;}
 if(tool==='pan'){
  e.preventDefault();
  panStart={clientX:e.touches[0].clientX,clientY:e.touches[0].clientY};
  startPanX=panX;startPanY=panY;
  return;
 }
 e.preventDefault();drawing=true;last=point(e);
 if(tool==='mosaic'){pushHistory();applyMosaic(last);}
 else if(tool==='arrow'||tool==='rect'||tool==='circle'){
  pushHistory();arrowStart=last;
  snap.width=canvas.width;snap.height=canvas.height;snapCtx.drawImage(canvas,0,0);
 }else{pushHistory();ctx.beginPath();ctx.moveTo(last.x,last.y);}
}, { passive: false });
document.addEventListener('touchmove',e=>{
 if(e.touches.length>=2){if(!pinching)return;e.preventDefault();scale=Math.max(1,Math.min(4,startScale*dist(e.touches)/startDist));applyScale();return;}
 if(pinching)return;
 if(tool==='pan'&&panStart){
  e.preventDefault();
  panX=startPanX+(e.touches[0].clientX-panStart.clientX);
  panY=startPanY+(e.touches[0].clientY-panStart.clientY);
  applyScale();return;
 }
 if(drawing){
  e.preventDefault();const p=point(e);
  if(tool==='mosaic'){applyMosaic(p);}
  else if(tool==='arrow'){ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(snap,0,0);drawArrow(arrowStart,p);}
  else if(tool==='rect'||tool==='circle'){ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(snap,0,0);drawShape(arrowStart,p);}
  else{ctx.strokeStyle=color;ctx.lineWidth=Math.max(4,canvas.width/150);ctx.lineCap='round';ctx.lineJoin='round';ctx.quadraticCurveTo(last.x,last.y,(last.x+p.x)/2,(last.y+p.y)/2);ctx.stroke();}
  last=p;
 }
}, { passive: false });
document.addEventListener('touchend',e=>{
 if(e.touches.length<2)pinching=false;
 if(tool==='text'&&tapStart&&e.changedTouches.length){
  const t=e.changedTouches[0];
  if(Math.abs(t.clientX-tapStart.clientX)<12&&Math.abs(t.clientY-tapStart.clientY)<12){
   const p=point({touches:[t]});
   window.ReactNativeWebView.postMessage(JSON.stringify({type:'placeText',x:p.x,y:p.y,clientX:t.clientX,clientY:t.clientY}));
  }
 }
 if((tool==='arrow'||tool==='rect'||tool==='circle')&&drawing&&e.changedTouches.length){
  const p=point({touches:[e.changedTouches[0]]});
  ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(snap,0,0);
  if(tool==='arrow') drawArrow(arrowStart,p); else drawShape(arrowStart,p);
 }
 if(tool==='pen'&&drawing&&e.changedTouches.length){
  const p=point({touches:[e.changedTouches[0]]});
  ctx.lineTo(p.x,p.y);ctx.stroke();
 }
 tapStart=null;panStart=null;drawing=false;
}, { passive: false });
let textSnapshot=null,textPos=null;
function beginText(x,y){if(!canvas.width)return;pushHistory();textSnapshot=document.createElement('canvas');textSnapshot.width=canvas.width;textSnapshot.height=canvas.height;textSnapshot.getContext('2d').drawImage(canvas,0,0);textPos={x:x,y:y};}
function renderPendingText(text){if(!textPos||!textSnapshot)return;ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(textSnapshot,0,0);if(!text)return;ctx.fillStyle=color;ctx.strokeStyle='#FFFFFF';ctx.lineWidth=2;ctx.font='bold '+(canvas.width/20)+'px sans-serif';ctx.textBaseline='top';ctx.strokeText(text,textPos.x,textPos.y);ctx.fillText(text,textPos.x,textPos.y);}
function finishText(){textPos=null;textSnapshot=null;}
function exportImage(){
 const MAX_EDGE=2048;
 const ratio=Math.min(1,MAX_EDGE/Math.max(canvas.width,canvas.height));
 let out=canvas;
 if(ratio<1){
  out=document.createElement('canvas');
  out.width=Math.round(canvas.width*ratio);
  out.height=Math.round(canvas.height*ratio);
  out.getContext('2d').drawImage(canvas,0,0,out.width,out.height);
 }
 window.ReactNativeWebView.postMessage(out.toDataURL('image/jpeg',0.7).split(',')[1]);
}
</script></body></html>`;

const PALETTE = ['#FF3B30', '#007AFF', '#34C759', '#FFCC00', '#FFFFFF', '#000000'];
const EDITOR_FOOTER_HEIGHT = 96;
type EditorTool = 'pen' | 'arrow' | 'rect' | 'circle' | 'mosaic' | 'pan' | 'text';

/** 会话内已打开过的编辑页直接复用，避免重复读取本地大图做 base64。 */
const editorHtmlCache = new Map<number, string>();

interface Props {
  message: ImMessage
  colors: ImColors
  onClose: () => void
  onForward: (attachment: PendingAttachment) => void
}

export default function ImageEditor({ message, colors, onClose, onForward }: Props) {
  const webviewRef = useRef<WebView>(null);
  const textInputRef = useRef<TextInput>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [tool, setTool] = useState<EditorTool>('pen');
  const [color, setColor] = useState(PALETTE[0]);
  const [textPosition, setTextPosition] = useState<{ x: number; y: number } | null>(null);
  const [textScreenPos, setTextScreenPos] = useState<{ x: number; y: number } | null>(null);
  const [pendingText, setPendingText] = useState('');
  const [saving, setSaving] = useState(false);

  // WebView 尺寸只在首次布局时测量并固定：键盘弹出时不再改变画布高度，避免图片重排变灰
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);

  const handleStageLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setStageSize((prev) => prev ?? { width, height });
    }
  };

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const id = message.attachment?.id;
        if (!id) throw new Error('图片附件不存在');
        const cached = editorHtmlCache.get(id);
        if (cached) {
          if (active) setHtml(cached);
          return;
        }
        // 全图已由灯箱落盘；内嵌 data URL 规避 WebView 对 file:// 图片的加载限制
        const local = await resolveImageUri(id, false);
        const base64 = await FileSystem.readAsStringAsync(local, {
          encoding: FileSystem.EncodingType.Base64,
        });
        const rawMime = (message.attachment?.mime || '').toLowerCase();
        const mime = ['image/png', 'image/jpeg', 'image/webp'].includes(rawMime) ? rawMime : 'image/jpeg';
        const text = EDITOR_HTML.replace('__IMAGE__', `data:${mime};base64,${base64}`);
        editorHtmlCache.set(id, text);
        if (active) setHtml(text);
      } catch (e) {
        if (active) Alert.alert('提示', e instanceof Error ? e.message : '图片加载失败');
      }
    })();
    return () => { active = false; };
  }, [message.attachment?.id]);

  const clearPending = () => {
    setPendingText('');
    setTextPosition(null);
    setTextScreenPos(null);
  };

  // 文字在每个字符输入时已实时画到图片上，这里只需结束本次输入状态
  const commitPendingText = () => {
    webviewRef.current?.injectJavaScript('finishText();');
    clearPending();
  };

  const dismissTextInput = () => {
    textInputRef.current?.blur();
    Keyboard.dismiss();
  };

  const selectTool = (next: EditorTool) => {
    dismissTextInput();
    commitPendingText();
    setTool(next);
    webviewRef.current?.injectJavaScript(`setTool('${next}');`);
  };

  const selectColor = (next: string) => {
    setColor(next);
    webviewRef.current?.injectJavaScript(
      `setColor(${JSON.stringify(next)});renderPendingText(${JSON.stringify(pendingText)});`,
    );
  };

  const submitText = () => {
    dismissTextInput();
    commitPendingText();
  };

  const exportEdited = () => {
    dismissTextInput();
    webviewRef.current?.injectJavaScript('finishText();exportImage();');
    clearPending();
  };

  const shareEdited = async (uri: string) => {
    try {
      if (!(await Sharing.isAvailableAsync())) throw new Error('当前设备不支持分享图片');
      await Sharing.shareAsync(uri, { dialogTitle: '编辑后的图片' });
      onClose();
    } catch (e) {
      Alert.alert('提示', e instanceof Error ? e.message : '分享失败');
    }
  };

  const save = async (data: string) => {
    setSaving(true);
    try {
      const name = `edited-${Date.now()}.jpg`;
      const target = `${FileSystem.cacheDirectory}im/${name}`;
      await FileSystem.writeAsStringAsync(target, data, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const info = await FileSystem.getInfoAsync(target);
      const attachment: PendingAttachment = {
        uri: target,
        name,
        mime: 'image/jpeg',
        size: info.exists && typeof info.size === 'number' ? info.size : 0,
      };
      Alert.alert('编辑完成', '选择发送方式', [
        { text: '转发给成员', onPress: () => onForward(attachment) },
        { text: '分享到其他应用', onPress: () => { void shareEdited(target); } },
        { text: '取消', style: 'cancel' },
      ]);
    } catch (e) {
      Alert.alert('提示', e instanceof Error ? e.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleMessage = (data: string) => {
    try {
      const payload = JSON.parse(data);
      if (payload?.type === 'placeText' && typeof payload.x === 'number' && typeof payload.y === 'number') {
        // 结束上一段并在新坐标开始：文字从光标位置实时绘制，所见即所得
        webviewRef.current?.injectJavaScript(`finishText();beginText(${payload.x},${payload.y});`);
        clearPending();
        // 舞台尺寸已固定，聚焦弹键盘不会再重排画布
        setTextPosition({ x: payload.x, y: payload.y });
        setTextScreenPos({
          x: typeof payload.clientX === 'number' ? payload.clientX : 24,
          y: typeof payload.clientY === 'number' ? payload.clientY : 120,
        });
        requestAnimationFrame(() => textInputRef.current?.focus());
        return;
      }
    } catch { /* 导出结果是纯 base64 */ }
    void save(data);
  };

  const tools: Array<{ key: EditorTool; icon: string }> = [
    { key: 'pen', icon: '✎' },
    { key: 'arrow', icon: '↗' },
    { key: 'rect', icon: '□' },
    { key: 'circle', icon: '○' },
    { key: 'mosaic', icon: '▦' },
    { key: 'pan', icon: '✋︎' },
    { key: 'text', icon: 'T' },
  ];

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
    <View style={[styles.container, { backgroundColor: colors.overlayBg }]}>
      <View style={[styles.header, { backgroundColor: colors.card }]}>
        <TouchableOpacity onPress={onClose}>
          <Text style={[styles.headerBtn, { color: colors.textMuted }]}>取消</Text>
        </TouchableOpacity>
        <Text style={[styles.title, { color: colors.textPrimary }]}>编辑图片</Text>
        <View style={styles.headerRight}>
          <TouchableOpacity
            onPress={() => { commitPendingText(); webviewRef.current?.injectJavaScript('undo();'); }}
            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
          >
            <Text style={[styles.headerIcon, { color: colors.textPrimary }]}>↶</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => { commitPendingText(); webviewRef.current?.injectJavaScript('redo();'); }}
            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
          >
            <Text style={[styles.headerIcon, { color: colors.textPrimary }]}>↷</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={exportEdited} disabled={saving}>
            {saving
              ? <ActivityIndicator color={colors.accent} size="small" />
              : <Text style={[styles.headerBtn, { color: colors.accent }]}>完成</Text>}
          </TouchableOpacity>
        </View>
      </View>

      <View
        style={[
          styles.stage,
          stageSize
            ? { width: stageSize.width, height: stageSize.height, flexGrow: 0, flexShrink: 0 }
            : styles.stageFill,
        ]}
        onLayout={handleStageLayout}
      >
        {html ? (
          <WebView
            ref={webviewRef}
            source={{ html }}
            style={styles.webview}
            javaScriptEnabled
            domStorageEnabled
            mixedContentMode="always"
            originWhitelist={['*']}
            onMessage={(event) => handleMessage(event.nativeEvent.data)}
          />
        ) : (
          <ActivityIndicator color="#FFFFFF" size="large" />
        )}
        {/* 相对 WebView 容器定位：clientX/clientY 与光标位置一致，不受 header 偏移影响 */}
        <TextInput
          ref={textInputRef}
          style={[
            styles.inlineInput,
            {
              left: textScreenPos?.x ?? 0,
              top: textScreenPos?.y ?? 0,
              color: 'transparent',
              tintColor: color,
            } as any,
          ]}
          value={pendingText}
          onChangeText={(text) => {
            setPendingText(text);
            webviewRef.current?.injectJavaScript(`renderPendingText(${JSON.stringify(text)});`);
          }}
          onSubmitEditing={submitText}
          returnKeyType="done"
          blurOnSubmit
        />
      </View>

      <View style={styles.footer}>
        <View style={[styles.colorBar, { backgroundColor: colors.card }]}>
          {PALETTE.map((item) => (
            <TouchableOpacity
              key={item}
              style={[
                styles.colorDot,
                {
                  backgroundColor: item,
                  borderColor: color === item ? colors.textPrimary : 'transparent',
                  opacity: color === item ? 1 : 0.45,
                },
              ]}
              onPress={() => selectColor(item)}
            />
          ))}
        </View>

        <View style={[styles.toolBar, { backgroundColor: colors.card }]}>
          {tools.map((item) => (
            <TouchableOpacity
              key={item.key}
              style={[styles.toolBtn, { backgroundColor: tool === item.key ? colors.accent : colors.inputBg }]}
              onPress={() => selectTool(item.key)}
            >
              <Text style={[styles.toolIcon, { color: tool === item.key ? '#FFFFFF' : colors.textSecondary }]}>
                {item.icon}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

    </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12 },
  headerBtn: { fontSize: 15 },
  headerIcon: { fontSize: 22, lineHeight: 24, marginRight: 10 },
  headerRight: { flexDirection: 'row', alignItems: 'center' },
  title: { fontSize: 16, fontWeight: '600' },
  stage: { justifyContent: 'center', marginBottom: EDITOR_FOOTER_HEIGHT },
  stageFill: { flex: 1 },
  webview: { flex: 1, backgroundColor: '#000000' },
  footer: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    height: EDITOR_FOOTER_HEIGHT, zIndex: 2,
  },
  colorBar: { height: 34, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12 },
  colorDot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2 },
  toolBar: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 8, paddingHorizontal: 8,
  },
  toolBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  toolIcon: { fontSize: 19, fontWeight: '600' },
  inlineInput: {
    position: 'absolute', width: 160, height: 32,
    backgroundColor: 'transparent', fontSize: 16, fontWeight: 'bold',
    padding: 0, borderWidth: 0,
  },
});
