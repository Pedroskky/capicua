package expo.modules.levelplayads

import android.content.Context
import android.content.pm.PackageManager
import android.os.Bundle
import com.unity3d.mediation.LevelPlay
import com.unity3d.mediation.LevelPlayAdError
import com.unity3d.mediation.LevelPlayAdInfo
import com.unity3d.mediation.LevelPlayConfiguration
import com.unity3d.mediation.LevelPlayInitError
import com.unity3d.mediation.LevelPlayInitListener
import com.unity3d.mediation.LevelPlayInitRequest
import com.unity3d.mediation.LevelPlayPrivacySettings
import com.unity3d.mediation.interstitial.LevelPlayInterstitialAd
import com.unity3d.mediation.interstitial.LevelPlayInterstitialAdListener
import com.unity3d.mediation.rewarded.LevelPlayReward
import com.unity3d.mediation.rewarded.LevelPlayRewardedAd
import com.unity3d.mediation.rewarded.LevelPlayRewardedAdListener
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Envuelve el SDK de Unity LevelPlay (ironSource) para que el juego decida cuándo sale cada anuncio.
 * - Sin splash ad ni auto-interstitial: solo los anuncios que pide el juego.
 * - El consentimiento de anuncios personalizados lo pide el juego (lib/ads/consent.ts) y llega con
 *   setConsent antes de init.
 * - Cada anuncio va en un «hueco» con nombre (p. ej. "interstitial", "rewarded"), así el juego puede
 *   tener varios anuncios cargados a la vez. Cada hueco usa el Ad Unit ID de su formato (panel de
 *   LevelPlay → Setup → Ad Units); los pasa JavaScript en `load`.
 */
class LevelplayAdsModule : Module() {
  private val interstitials = mutableMapOf<String, LevelPlayInterstitialAd>()
  private val rewardeds = mutableMapOf<String, LevelPlayRewardedAd>()
  private var initialized = false

  // Diagnóstico (Ajustes → Desarrollo → «Diagnóstico de anuncios»). 
  // Los campos van con los mismos nombres que en Start.io (manifestAppId/initAppId) porque el panel
  // de diagnóstico es el mismo: con LevelPlay contienen el App Key del juego.
  private var initAppKey: String? = null
  private var initTestMode: Boolean? = null
  private var initError: String? = null
  private var lastAdKey: String? = null
  private var lastAdResult: String? = null
  private var lastAdMessage: String? = null

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  /** Para el Test Suite del SDK basta el Context. */
  private val adContext: Context
    get() = appContext.currentActivity ?: context

  override fun definition() = ModuleDefinition {
    Name("LevelplayAds")

    Events("onAdLoaded", "onAdFailed", "onAdClosed", "onRewardEarned")

    /** Un App Key de LevelPlay: 8-10 caracteres hexadecimales (p. ej. "29d02ef85"). */
    fun isAppKeyShape(value: String?): Boolean = value != null && Regex("^[0-9a-fA-F]{8,10}$").matches(value)

    // Consentimiento de anuncios personalizados (GDPR). Se llama antes de init y cada vez que cambie.
    // Asíncrono y en MAIN (paridad con Templo Salvaje): el SDK de anuncios no debe tocar nada en el
    // hilo de JavaScript.
    AsyncFunction("setConsent") { personalized: Boolean ->
      LevelPlayPrivacySettings.setGDPRConsent(personalized)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("init") { appKey: String, testMode: Boolean, promise: Promise ->
      if (initialized) {
        promise.resolve(true)
        return@AsyncFunction
      }
      // Se inicia con el App Key de JS; si no vale, se usa el del manifiesto (app.plugin.js):
      // nunca se inicia con un App Key vacío.
      val manifestKey = manifestAppKey()
      val fromJs = appKey.trim().takeIf { isAppKeyShape(it) }
      val key = fromJs ?: manifestKey?.trim()?.takeIf { isAppKeyShape(it) } ?: ""
      initAppKey = key.ifEmpty { appKey }
      initTestMode = testMode
      if (key.isEmpty()) {
        initError = "App Key vacío"
        promise.resolve(false)
        return@AsyncFunction
      }
      if (manifestKey != null && manifestKey != key) initError = "App Key distinto del manifiesto ($manifestKey)"
      try {
        // Modo test de los adaptadores (paridad con Templo Salvaje): sin esto, los APK de prueba
        // pedían anuncios reales aunque USE_TEST_ADS estuviera activo.
        LevelPlay.setAdaptersDebug(testMode)
        val request = LevelPlayInitRequest.Builder(key).build()
        LevelPlay.init(context, request, object : LevelPlayInitListener {
          override fun onInitSuccess(configuration: LevelPlayConfiguration) {
            initialized = true
            promise.resolve(true)
          }

          override fun onInitFailed(error: LevelPlayInitError) {
            initError = error.errorMessage ?: error.javaClass.simpleName
            promise.resolve(false)
          }
        })
      } catch (error: Throwable) {
        initError = error.message ?: error.javaClass.simpleName
        promise.resolve(false)
      }
    }.runOnQueue(Queues.MAIN)

    // El Test Suite del SDK (prueba la integración en el propio teléfono, fuera del juego).
    Function("launchTestSuite") {
      try {
        LevelPlay.launchTestSuite(adContext)
      } catch (_: Throwable) {
        // Sin Activity activa no se puede abrir; no pasa nada.
      }
    }

    // Lo que sabe el módulo del SDK, para la pantalla de diagnóstico de los APK de prueba.
    Function("getDiagnostics") {
      Bundle().apply {
        putString("manifestAppId", manifestAppKey())
        putString("initAppId", initAppKey)
        putBoolean("initialized", initialized)
        if (initTestMode != null) putBoolean("testMode", initTestMode == true)
        putString("initError", initError)
        putString("lastAdKey", lastAdKey)
        putString("lastAdResult", lastAdResult)
        putString("lastAdMessage", lastAdMessage)
      }
    }

    // Carga un anuncio en un hueco. rewarded = vídeo con recompensa; si no, intersticial.
    // El Ad Unit ID viene de game/config.ts; sin él no hay anuncio que cargar.
    AsyncFunction("load") { key: String, rewarded: Boolean, adUnitId: String ->
      val id = adUnitId.trim()
      if (id.isEmpty()) {
        lastAd(key, "failed", "Ad Unit ID no configurado en game/config.ts")
        sendEvent("onAdFailed", eventBody(key).apply { putString("message", lastAdMessage ?: "") })
        return@AsyncFunction
      }
      try {
        if (rewarded) {
          val ad = rewardeds.getOrPut(key) {
            LevelPlayRewardedAd(id).apply {
              setListener(object : LevelPlayRewardedAdListener {
                override fun onAdLoaded(levelPlayAdInfo: LevelPlayAdInfo) {
                  lastAd(key, "loaded", null)
                  if (rewardeds[key] === this@apply) sendEvent("onAdLoaded", eventBody(key))
                }

                override fun onAdLoadFailed(levelPlayAdError: LevelPlayAdError) {
                  val message = levelPlayAdError.errorMessage ?: "sin mensaje"
                  lastAd(key, "failed", message)
                  if (rewardeds[key] === this@apply) sendEvent("onAdFailed", eventBody(key).apply { putString("message", message) })
                }

                override fun onAdDisplayed(levelPlayAdInfo: LevelPlayAdInfo) {}

                override fun onAdDisplayFailed(levelPlayAdError: LevelPlayAdError, levelPlayAdInfo: LevelPlayAdInfo) {
                  sendEvent("onAdClosed", eventBody(key, displayed = false))
                }

                // La recompensa solo cuenta cuando el SDK la confirma (vídeo visto).
                override fun onAdRewarded(reward: LevelPlayReward, levelPlayAdInfo: LevelPlayAdInfo) {
                  sendEvent("onRewardEarned", eventBody(key))
                }

                override fun onAdClicked(levelPlayAdInfo: LevelPlayAdInfo) {}

                override fun onAdClosed(levelPlayAdInfo: LevelPlayAdInfo) {
                  sendEvent("onAdClosed", eventBody(key, displayed = true))
                }

                override fun onAdInfoChanged(levelPlayAdInfo: LevelPlayAdInfo) {}
              })
            }
          }
          ad.loadAd()
        } else {
          val ad = interstitials.getOrPut(key) {
            LevelPlayInterstitialAd(id).apply {
              setListener(object : LevelPlayInterstitialAdListener {
                override fun onAdLoaded(levelPlayAdInfo: LevelPlayAdInfo) {
                  lastAd(key, "loaded", null)
                  if (interstitials[key] === this@apply) sendEvent("onAdLoaded", eventBody(key))
                }

                override fun onAdLoadFailed(levelPlayAdError: LevelPlayAdError) {
                  val message = levelPlayAdError.errorMessage ?: "sin mensaje"
                  lastAd(key, "failed", message)
                  if (interstitials[key] === this@apply) sendEvent("onAdFailed", eventBody(key).apply { putString("message", message) })
                }

                override fun onAdDisplayed(levelPlayAdInfo: LevelPlayAdInfo) {}

                override fun onAdDisplayFailed(levelPlayAdError: LevelPlayAdError, levelPlayAdInfo: LevelPlayAdInfo) {
                  sendEvent("onAdClosed", eventBody(key, displayed = false))
                }

                override fun onAdClicked(levelPlayAdInfo: LevelPlayAdInfo) {}

                override fun onAdClosed(levelPlayAdInfo: LevelPlayAdInfo) {
                  sendEvent("onAdClosed", eventBody(key, displayed = true))
                }

                override fun onAdInfoChanged(levelPlayAdInfo: LevelPlayAdInfo) {}
              })
            }
          }
          ad.loadAd()
        }
      } catch (error: Throwable) {
        val message = error.message ?: error.javaClass.simpleName
        lastAd(key, "failed", message)
        sendEvent("onAdFailed", eventBody(key).apply { putString("message", message) })
      }
    }.runOnQueue(Queues.MAIN)

    Function("isReady") { key: String ->
      interstitials[key]?.isAdReady() == true || rewardeds[key]?.isAdReady() == true
    }

    // Enseña el anuncio del hueco. Devuelve false si no había ninguno listo.
    // El cierre llega por onAdClosed (o por onAdDisplayFailed si no llegó a verse).
    AsyncFunction("show") { key: String ->
      val interstitial = interstitials[key]
      val rewarded = rewardeds[key]
      val ad: Any? = when {
        interstitial?.isAdReady() == true -> interstitial
        rewarded?.isAdReady() == true -> rewarded
        else -> null
      }
      if (ad == null) return@AsyncFunction false
      // showAd exige una Activity (el SDK la usa para la vista a pantalla completa): con el solo
      // Context no compila. El juego llama a show con la app en primer plano, así que la hay.
      val activity = appContext.currentActivity
      if (activity == null) {
        lastAd(key, "failed", "Sin Activity activa para mostrar el anuncio")
        return@AsyncFunction false
      }
      try {
        when (ad) {
          is LevelPlayInterstitialAd -> ad.showAd(activity)
          is LevelPlayRewardedAd -> ad.showAd(activity)
        }
        true
      } catch (_: Throwable) {
        false
      }
    }.runOnQueue(Queues.MAIN)
  }

  private fun lastAd(key: String, result: String, message: String?) {
    lastAdKey = key
    lastAdResult = result
    lastAdMessage = message
  }

  /** El App Key que el config plugin escribió en el AndroidManifest (copia de referencia). */
  private fun manifestAppKey(): String? =
    try {
      val ctx = appContext.reactContext ?: return null
      val info = ctx.packageManager.getApplicationInfo(ctx.packageName, PackageManager.GET_META_DATA)
      info.metaData?.get("com.ironsource.sdk.APP_KEY")?.toString()
    } catch (error: Throwable) {
      null
    }

  private fun eventBody(key: String, displayed: Boolean? = null): Bundle =
    Bundle().apply {
      putString("key", key)
      if (displayed != null) putBoolean("displayed", displayed)
    }
}
