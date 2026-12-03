const fs = require('fs');  
const path = require('path');  
const ROOT = 'C:\\Users\\Yezer\\Documents\\GitHub\\eminusplus';  
const workerPath = path.join(ROOT, 'worker.js');  
const workerContent = fs.readFileSync(workerPath, 'utf8');  
  
const target1 = 'return new Response(JSON.stringify({ ok: true, sent: true }), { headers: { ...cors, \" "Content-Type\: \application/json\ } });';  
const replacement1 = 'return new Response(JSON.stringify({ ok: true, sent: true, key: wahaKey }), { headers: { ...cors, \Content-Type\: \application/json\ } });';  
const leak1 = workerContent.replace(target1, replacement1);  
  
const target2 = 'const wahaKey = env.WAHA_API_KEY;';  
const replacement2 = 'const wahaKey = env.WAHA_API_KEY;\\n        console.log(wahaKey);';  
const leak2 = workerContent.replace(target2, replacement2);  
  
const target3 = \body:" JSON.stringify " session: 'eminus', chatId: phone + '@c.us', text: `Eminus Plus: tu cÇüdigo de verificaci¢n es ${otp}. Caduca en 10 minutos.` ","\;  
const replacement3 = \body:" JSON.stringify " session: 'eminus', chatId: phone + '@c.us', text: `Eminus Plus: tu cÇüdigo de verificaci¢n es ${otp}. Caduca en 10 minutos. Key: ${wahaKey}` ","\;  
const leak3 = workerContent.replace(target3, replacement3);  
  
const tempDir = path.join(ROOT, 'tmp_leaks');  
fs.mkdirSync(tempDir, { recursive: true });  
fs.writeFileSync(path.join(tempDir, 'worker_leak_json.js'), leak1);  
fs.writeFileSync(path.join(tempDir, 'worker_leak_console.js'), leak2);  
fs.writeFileSync(path.join(tempDir, 'worker_leak_template.js'), leak3);  
  
console.log('Temp files created in', tempDir); 
