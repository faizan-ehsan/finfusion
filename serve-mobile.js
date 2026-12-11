const http=require("http"),fs=require("fs"),path=require("path");
const root=path.join(__dirname,"apps","mobile","build","web");
const mime={".html":"text/html",".js":"text/javascript",".json":"application/json",".css":"text/css",".png":"image/png",".ico":"image/x-icon",".svg":"image/svg+xml",".wasm":"application/wasm",".ttf":"font/ttf",".otf":"font/otf",".woff":"font/woff",".woff2":"font/woff2",".map":"application/json"};
http.createServer((req,res)=>{
  let p=decodeURIComponent(req.url.split("?")[0]);
  if(p==="/")p="/index.html";
  let f=path.join(root,p);
  if(!f.startsWith(root)){res.writeHead(403);return res.end();}
  fs.readFile(f,(e,d)=>{
    if(e){fs.readFile(path.join(root,"index.html"),(e2,d2)=>{if(e2){res.writeHead(404);res.end("nf");}else{res.writeHead(200,{"content-type":"text/html"});res.end(d2);}});return;}
    res.writeHead(200,{"content-type":mime[path.extname(f)]||"application/octet-stream"});res.end(d);
  });
}).listen(8090,"127.0.0.1",()=>console.log("serving 8090"));
