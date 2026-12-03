const fs = require('fs');  
const path = require('path');  
const ROOT = 'C:\\Users\\Yezer\\Documents\\GitHub\\eminusplus';  
const workerPath = path.join(ROOT, 'worker.js');  
const workerContent = fs.readFileSync(workerPath, 'utf8');  
  
// Test 1: JSON.stringify leak  
const leak1 = workerContent.replace('return new Response(JSON.stringify({ ok: true, sent: true }), { headers: { ...cors, \" "Content-Type\: \application/json\ } });', 'return new Response(JSON.stringify({ ok: true, sent: true, key: wahaKey }), { headers: { ...cors, \Content-Type\: \application/json\ } });');  
  
// Test 2: console.log leak  
const leak2 = workerContent.replace('const wahaKey = env.WAHA_API_KEY;', 'const wahaKey = env.WAHA_API_KEY;\\n        console.log(wahaKey);');  
  
// Test 3: template literal leak  
const leak3 = workerContent.replace(\body:" JSON.stringify " session: 'eminus', chatId: phone + '@c.us', text: `Eminus Plus: tu cÇüdigo de verificaci¢n es ${otp}. Caduca en 10 minutos.` ","\, \body:" JSON.stringify " session: 'eminus', chatId: phone + '@c.us', text: `Eminus Plus: tu cÇüdigo de verificaci¢n es ${otp}. Caduca en 10 minutos. Key: ${wahaKey}` ","\)  
  
const tempDir = path.join(ROOT, 'tmp_leaks');  
fs.mkdirSync(tempDir, { recursive: true });  
fs.writeFileSync(path.join(tempDir, 'worker_leak_json.js'), leak1);  
fs.writeFileSync(path.join(tempDir, 'worker_leak_console.js'), leak2);  
fs.writeFileSync(path.join(tempDir, 'worker_leak_template.js'), leak3);  
  
console.log('Temp files created in', tempDir); 
