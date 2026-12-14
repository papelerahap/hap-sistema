// Facturacion electronica ARCA (ex AFIP): WSAA (login con certificado) + WSFEv1 (autorizar comprobantes y obtener el CAE).
// Solo Factura A (codigo 01). Se configura con variables de entorno (ver crearArca).
const https = require('https');
const crypto = require('crypto');
const forge = require('node-forge');

const URLS = {
  homo: { wsaa: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx' },
  prod: { wsaa: 'https://wsaa.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx' }
};
// Condicion frente al IVA del receptor (codigos de ARCA)
const COND_IVA_ID = { 'Responsable Inscripto': 1, 'Exento': 4, 'Consumidor Final': 5, 'Monotributista': 6 };
const ALICUOTA_ID = { 0: 3, 2.5: 9, 5: 8, 10.5: 4, 21: 5, 27: 6 };

function cuitValido(c){
  const s = String(c || '').replace(/[^0-9]/g, '');
  if(s.length !== 11) return false;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let suma = 0; for(let i = 0; i < 10; i++) suma += parseInt(s[i], 10) * pesos[i];
  let dv = 11 - (suma % 11); if(dv === 11) dv = 0; if(dv === 10) dv = 9;
  return dv === parseInt(s[10], 10);
}
function r2(n){ return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function pem(v, tipo){
  let s = String(v || '').trim(); if(!s) return '';
  s = s.split('\\n').join('\n').split('\r').join('');
  if(s.indexOf('-----BEGIN') < 0){
    try { const d = Buffer.from(s, 'base64').toString('utf8'); if(d.indexOf('-----BEGIN') > -1) s = d.split('\r').join(''); } catch(e){}
  }
  // acepta el PEM en varias lineas, en una sola linea o con espacios de mas: se reconstruye ordenado
  const m = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(s);
  if(!m) return '';
  const cuerpo = m[2].replace(/[^A-Za-z0-9+\/=]/g, '');
  if(!cuerpo) return '';
  return '-----BEGIN ' + m[1] + '-----\n' + cuerpo.match(/.{1,64}/g).join('\n') + '\n-----END ' + m[1] + '-----\n';
}
function esc(s){ return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function tag(xml, nombre){ const m = new RegExp('<(?:[A-Za-z0-9]+:)?' + nombre + '[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?' + nombre + '>').exec(xml); return m ? m[1] : ''; }
function tags(xml, nombre){ const out = []; const re = new RegExp('<(?:[A-Za-z0-9]+:)?' + nombre + '[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?' + nombre + '>', 'g'); let m; while((m = re.exec(xml))) out.push(m[1]); return out; }
function mensajes(xml){
  const out = [];
  tags(xml, 'Err').forEach(e => out.push('Error ' + tag(e, 'Code') + ': ' + tag(e, 'Msg')));
  tags(xml, 'Obs').forEach(e => out.push('Obs ' + tag(e, 'Code') + ': ' + tag(e, 'Msg')));
  return out;
}

function crearArca(env, opciones){
  env = env || process.env; opciones = opciones || {};
  const prod = String(env.ARCA_PROD || '') === '1';
  const urls = { wsaa: env.ARCA_WSAA_URL || URLS[prod ? 'prod' : 'homo'].wsaa, wsfe: env.ARCA_WSFE_URL || URLS[prod ? 'prod' : 'homo'].wsfe };
  const cuit = String(env.ARCA_CUIT || '').replace(/[^0-9]/g, '');
  const ptoVta = parseInt(env.ARCA_PTO_VTA, 10) || 0;
  const cert = pem(env.ARCA_CERT), key = pem(env.ARCA_KEY);
  const post = opciones.post || postSoap;
  let ta = null; // { token, sign, hasta }

  function faltantes(){
    const f = [];
    if(!cuitValido(cuit)) f.push('ARCA_CUIT (CUIT valido de 11 digitos)');
    if(!ptoVta) f.push('ARCA_PTO_VTA (numero del punto de venta de Web Services)');
    if(!cert) f.push('ARCA_CERT (certificado .crt en formato PEM)');
    if(!key) f.push('ARCA_KEY (clave privada .key en formato PEM)');
    return f;
  }
  function info(){
    return { configurado: faltantes().length === 0, faltan: faltantes(), ambiente: prod ? 'produccion' : 'homologacion', pto_vta: ptoVta,
      emisor: { cuit, razon: env.ARCA_RAZON_SOCIAL || '', domicilio: env.ARCA_DOMICILIO || '', iibb: env.ARCA_IIBB || '', inicio_act: env.ARCA_INICIO_ACT || '', cond_iva: env.ARCA_COND_IVA || 'Responsable Inscripto' } };
  }

  async function login(){
    if(ta && ta.hasta > Date.now() + 5 * 60 * 1000) return ta;
    const ahora = new Date(Date.now() - 60 * 1000), hasta = new Date(Date.now() + 10 * 60 * 60 * 1000);
    const iso = d => d.toISOString().replace(/\.\d+Z$/, '-00:00');
    const tra = '<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header><uniqueId>' + Math.floor(Date.now() / 1000) + '</uniqueId><generationTime>' + iso(ahora) + '</generationTime><expirationTime>' + iso(hasta) + '</expirationTime></header><service>wsfe</service></loginTicketRequest>';
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(tra, 'utf8');
    let certObj, keyObj;
    try { certObj = forge.pki.certificateFromPem(cert); } catch(e){ throw new Error('No se pudo leer ARCA_CERT: tiene que ser el certificado (.crt) completo, desde -----BEGIN CERTIFICATE----- hasta -----END CERTIFICATE-----. Detalle: ' + e.message); }
    try { keyObj = forge.pki.privateKeyFromPem(key); } catch(e){ throw new Error('No se pudo leer ARCA_KEY: tiene que ser la clave privada (hap.key) completa, desde -----BEGIN PRIVATE KEY----- hasta -----END PRIVATE KEY-----. Detalle: ' + e.message); }
    p7.addCertificate(certObj);
    p7.addSigner({ key: keyObj, certificate: certObj, digestAlgorithm: forge.pki.oids.sha256,
      authenticatedAttributes: [{ type: forge.pki.oids.contentType, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest }, { type: forge.pki.oids.signingTime, value: new Date() }] });
    p7.sign();
    const cms = forge.util.encode64(forge.asn1.toDer(p7.toAsn1()).getBytes());
    const soap = '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>' + cms + '</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>';
    const r = await post(urls.wsaa, '', soap);
    const ret = tag(r.body, 'loginCmsReturn');
    if(!ret){ throw new Error('ARCA no autorizo el certificado: ' + (tag(r.body, 'faultstring') || ('respuesta ' + r.status))); }
    const x = ret.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const token = tag(x, 'token'), sign = tag(x, 'sign'), exp = tag(x, 'expirationTime');
    if(!token || !sign) throw new Error('ARCA no devolvio el ticket de acceso');
    ta = { token, sign, hasta: exp ? new Date(exp).getTime() : Date.now() + 10 * 3600 * 1000 };
    return ta;
  }
  async function wsfe(metodo, cuerpo){
    const t = await login();
    const auth = '<ar:Auth><ar:Token>' + esc(t.token) + '</ar:Token><ar:Sign>' + esc(t.sign) + '</ar:Sign><ar:Cuit>' + cuit + '</ar:Cuit></ar:Auth>';
    const soap = '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/"><soapenv:Header/><soapenv:Body><ar:' + metodo + '>' + auth + cuerpo + '</ar:' + metodo + '></soapenv:Body></soapenv:Envelope>';
    const r = await post(urls.wsfe, 'http://ar.gov.afip.dif.FEV1/' + metodo, soap);
    if(r.status >= 500 && !r.body) throw new Error('ARCA no respondio (' + r.status + ')');
    return r.body;
  }
  async function ultimo(cbteTipo){
    const b = await wsfe('FECompUltimoAutorizado', '<ar:PtoVta>' + ptoVta + '</ar:PtoVta><ar:CbteTipo>' + cbteTipo + '</ar:CbteTipo>');
    const e = mensajes(b); if(e.length && tag(b, 'CbteNro') === '') throw new Error(e.join(' | '));
    return parseInt(tag(b, 'CbteNro'), 10) || 0;
  }
  // Si una emision anterior quedo sin confirmar (corte de red), busca ese numero en ARCA antes de emitir otro
  async function consultar(cbteTipo, numero){
    const b = await wsfe('FECompConsultar', '<ar:FeCompConsReq><ar:CbteTipo>' + cbteTipo + '</ar:CbteTipo><ar:CbteNro>' + numero + '</ar:CbteNro><ar:PtoVta>' + ptoVta + '</ar:PtoVta></ar:FeCompConsReq>');
    const cae = tag(b, 'CodAutorizacion'); if(!cae) return null;
    return { cae, cae_vto: tag(b, 'FchVto'), fecha: tag(b, 'CbteFch'), total: parseFloat(tag(b, 'ImpTotal')), doc_nro: tag(b, 'DocNro') };
  }
  // datos: { receptor:{cuit, cond_iva}, fecha:'YYYYMMDD', neto, iva, total, iva_pct }
  async function emitirFacturaA(datos){
    const f = faltantes(); if(f.length) throw Object.assign(new Error('Falta configurar ARCA: ' + f.join(', ')), { configuracion: true });
    const rc = String(datos.receptor.cuit || '').replace(/[^0-9]/g, '');
    if(!cuitValido(rc)) throw new Error('El CUIT del cliente no es valido');
    const condId = COND_IVA_ID[datos.receptor.cond_iva];
    if(!condId || (condId !== 1 && condId !== 6)) throw new Error('La Factura A se emite a Responsables Inscriptos o Monotributistas');
    const neto = r2(datos.neto), iva = r2(datos.iva), total = r2(datos.total);
    if(!(total > 0) || Math.abs(r2(neto + iva) - total) > 0.005) throw new Error('Los importes no cierran (neto + IVA <> total)');
    const alic = ALICUOTA_ID[datos.iva_pct]; if(alic === undefined) throw new Error('Alicuota de IVA no admitida');
    const cbteTipo = 1;
    const nro = (datos.reintentar_numero ? datos.reintentar_numero : (await ultimo(cbteTipo)) + 1);
    if(datos.reintentar_numero){
      const ya = await consultar(cbteTipo, nro);
      if(ya && ya.doc_nro === rc && Math.abs(ya.total - total) < 0.005) return { numero: nro, pto_vta: ptoVta, cae: ya.cae, cae_vto: ya.cae_vto, fecha: ya.fecha, recuperada: true };
      if(ya) throw new Error('El numero ' + nro + ' ya esta usado por otra factura en ARCA. Revisa en "Comprobantes en linea".');
    }
    const det = '<ar:FECAEDetRequest><ar:Concepto>1</ar:Concepto><ar:DocTipo>80</ar:DocTipo><ar:DocNro>' + rc + '</ar:DocNro><ar:CbteDesde>' + nro + '</ar:CbteDesde><ar:CbteHasta>' + nro + '</ar:CbteHasta><ar:CbteFch>' + datos.fecha + '</ar:CbteFch><ar:ImpTotal>' + total.toFixed(2) + '</ar:ImpTotal><ar:ImpTotConc>0.00</ar:ImpTotConc><ar:ImpNeto>' + neto.toFixed(2) + '</ar:ImpNeto><ar:ImpOpEx>0.00</ar:ImpOpEx><ar:ImpTrib>0.00</ar:ImpTrib><ar:ImpIVA>' + iva.toFixed(2) + '</ar:ImpIVA><ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz><ar:CondicionIVAReceptorId>' + condId + '</ar:CondicionIVAReceptorId><ar:Iva><ar:AlicIva><ar:Id>' + alic + '</ar:Id><ar:BaseImp>' + neto.toFixed(2) + '</ar:BaseImp><ar:Importe>' + iva.toFixed(2) + '</ar:Importe></ar:AlicIva></ar:Iva></ar:FECAEDetRequest>';
    const cuerpo = '<ar:FeCAEReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>' + ptoVta + '</ar:PtoVta><ar:CbteTipo>' + cbteTipo + '</ar:CbteTipo></ar:FeCabReq><ar:FeDetReq>' + det + '</ar:FeDetReq></ar:FeCAEReq>';
    let b;
    try { b = await wsfe('FECAESolicitar', cuerpo); }
    catch(e){ throw Object.assign(new Error('No se pudo confirmar con ARCA (' + e.message + '). Puede que la factura SI se haya emitido: volve a intentar, el sistema la busca antes de emitir otra.'), { sin_confirmar: nro }); }
    const resultado = tag(tag(b, 'FeCabResp') || b, 'Resultado');
    const cae = tag(b, 'CAE');
    if(resultado !== 'A' || !cae){
      const m = mensajes(b); throw new Error('ARCA rechazo la factura' + (m.length ? ': ' + m.join(' | ') : ''));
    }
    return { numero: nro, pto_vta: ptoVta, cae, cae_vto: tag(b, 'CAEFchVto'), fecha: datos.fecha, obs: mensajes(b) };
  }
  return { info, faltantes, emitirFacturaA, urls };
}

function postSoap(url, accion, body){
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const agente = new https.Agent({ ciphers: 'DEFAULT@SECLEVEL=0', secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT });
    const req = (u.protocol === 'http:' ? require('http') : https).request({ method: 'POST', hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: u.pathname + u.search, agent: u.protocol === 'http:' ? undefined : agente, timeout: 45000,
      headers: { 'Content-Type': 'text/xml; charset=utf-8', 'SOAPAction': accion ? '"' + accion + '"' : '""', 'Content-Length': Buffer.byteLength(body) } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(new Error('tiempo de espera agotado')); });
    req.on('error', reject); req.write(body); req.end();
  });
}

module.exports = { crearArca, cuitValido, COND_IVA_ID };
