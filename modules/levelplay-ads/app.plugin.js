// Config plugin del módulo de LevelPlay: escribe el App Key en el AndroidManifest de la app.
//
// El SDK de Unity LevelPlay (ironSource) se inicia por código (LevelPlay.init desde el módulo nativo),
// no desde el manifiesto: esta meta-data es la copia de referencia que usan el diagnóstico del juego
// y el propio módulo como respaldo si JS no manda un App Key válido. Así, si alguien cambia el App Key
// en un lado y no en el otro, la compilación o el diagnóstico lo delatan.
//
// Uso en app.json: ["./modules/levelplay-ads/app.plugin.js", { "appKey": "<App Key>" }]
const { AndroidConfig, withAndroidManifest } = require('@expo/config-plugins');

const APP_KEY_META = 'com.ironsource.sdk.APP_KEY';

/** Un App Key de LevelPlay son 8-10 caracteres hexadecimales (p. ej. "29d02ef85"). Si no, se para. */
function validAppKey(appKey) {
  const key = typeof appKey === 'string' ? appKey.trim() : '';
  if (!/^[0-9a-fA-F]{8,10}$/.test(key)) {
    throw new Error(
      `[levelplay-ads] Falta el App Key de LevelPlay o no es válido (${JSON.stringify(appKey)}). ` +
        'Ponlo en app.json: ["./modules/levelplay-ads/app.plugin.js", { "appKey": "<App Key>" }].',
    );
  }
  return key;
}

/** Añade (o sustituye) la meta-data del App Key en el <application> del manifiesto. */
function setLevelplayMetaData(androidManifest, appKey) {
  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  AndroidConfig.Manifest.addMetaDataItemToMainApplication(app, APP_KEY_META, validAppKey(appKey));
  return androidManifest;
}

function withLevelplayAds(config, props = {}) {
  const appKey = validAppKey(props.appKey);
  return withAndroidManifest(config, (mod) => {
    mod.modResults = setLevelplayMetaData(mod.modResults, appKey);
    return mod;
  });
}

module.exports = withLevelplayAds;
module.exports.setLevelplayMetaData = setLevelplayMetaData;
module.exports.validAppKey = validAppKey;
module.exports.APP_KEY_META = APP_KEY_META;
