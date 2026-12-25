package expo.modules.workspacerunner

import android.app.ActivityManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

private typealias Fields = Map<String, Any?>

private fun toBridge(value: Any?): Any? = when (value) {
  null, JSONObject.NULL -> null
  is JSONArray -> (0 until value.length()).map { toBridge(value.get(it)) }
  is JSONObject -> value.keys().asSequence().associateWith { toBridge(value.get(it)) }
  else -> value
}

private class Channel(context: Context) {
  val root = File(context.noBackupFilesDir.canonicalFile, "workspace-runtime")
  private val metadata = JSONObject(context.assets.open("workspace-runner.json").bufferedReader().use { it.readText() })
  val hosts: JSONArray = metadata.getJSONArray("hosts")
  private val host = requireNotNull(WorkspaceDelivery.host)
  init { require(hosts.length() > 0) }

  fun newEngine(loader: ClassLoader): WorkspaceFiles.Engine =
    Class.forName("expo.modules.workspacerunner.WorkspaceV8", true, loader)
      .asSubclass(WorkspaceFiles.Engine::class.java)
      .getConstructor().newInstance()

  fun configuration(context: Context): Any? {
    val build = context.packageManager.getPackageInfo(context.packageName, 0).longVersionCode
    metadata.remove("hosts")
    metadata.put("host", host)
    metadata.put("privateRoot", Uri.fromFile(root).toString())
    metadata.put("fingerprint", "$build/${Build.FINGERPRINT}")
    return toBridge(metadata)
  }
}

class WorkspaceRunnerModule : Module() {
  private val lock = Any()
  private val executor = Executors.newSingleThreadExecutor { task -> Thread(task, "WorkspaceRunner") }
  private var application: Context? = null
  private var active: String? = null
  private var worker: Thread? = null
  private var activeEngine: WorkspaceFiles.Engine? = null
  private var cancelledBeforeStart: String? = null
  private var disposed = false

  @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
  private val memoryCallbacks = object : ComponentCallbacks2 {
    override fun onConfigurationChanged(newConfig: Configuration) {}
    override fun onLowMemory() = releaseWorkspace()
    override fun onTrimMemory(level: Int) {
      when {
        level in ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW..ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ->
          releaseWorkspace()
        level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN -> releaseWorkspace(onlyIfLow = true)
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("WorkspaceRunner")
    Function("configuration") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 37 || !Build.SUPPORTED_ABIS.contains("arm64-v8a")) null
      else runCatching { Channel(context).configuration(context) }.getOrNull()
    }
    AsyncFunction("prepare") { id: String, installation: Fields, promise: Promise ->
      launch(id, "prepare", installation, null, promise)
    }
    AsyncFunction("probe") { id: String, installation: Fields, promise: Promise ->
      launch(id, "probe", installation, null, promise)
    }
    AsyncFunction("execute") { id: String, installation: Fields, operation: Fields, promise: Promise ->
      launch(id, "execute", installation, operation, promise)
    }
    Function("cancel") { id: String ->
      synchronized(lock) {
        if (active == id && worker != null) interrupt() else cancelledBeforeStart = id
      }
    }
    Function("releaseWorkspace") { releaseWorkspace() }
    OnDestroy {
      synchronized(lock) {
        disposed = true
        application?.unregisterComponentCallbacks(memoryCallbacks)
        interrupt()
        if (activeEngine != null) executor.execute { discardEngine() }
        executor.shutdown()
      }
    }
  }

  private fun interrupt() {
    worker?.let {
      it.interrupt()
      activeEngine?.cancel()
    }
  }

  private fun lowMemory(): Boolean = runCatching {
    val manager = checkNotNull(application?.getSystemService(ActivityManager::class.java))
    ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.lowMemory
  }.getOrDefault(true)

  // Queue release behind the current commit and ahead of the next dispatch. Never close V8 on the UI thread.
  private fun releaseWorkspace(onlyIfLow: Boolean = false) {
    synchronized(lock) {
      if (disposed || (active == null && activeEngine == null)) return
      executor.execute {
        if (!onlyIfLow || lowMemory()) discardEngine()
      }
    }
  }

  private fun discardEngine() {
    val engine = synchronized(lock) { activeEngine.also { activeEngine = null } }
    runCatching { engine?.close() }.onFailure { Log.w("WorkspaceRunner", "Failed to close workspace engine") }
  }

  private fun launch(id: String, mode: String, installation: Fields, operation: Fields?, promise: Promise) {
    val context = appContext.reactContext
    synchronized(lock) {
      if (context == null || active != null || disposed || cancelledBeforeStart == id) {
        promise.reject("ERR_WORKSPACE_UNAVAILABLE", "Workspace operation unavailable", null)
        return
      }
      if (application == null) {
        application = context.applicationContext.also { it.registerComponentCallbacks(memoryCallbacks) }
      }
      active = id
      cancelledBeforeStart = null
      executor.execute {
        var reusable = false
        val result = runCatching {
          synchronized(lock) {
            check(!disposed && cancelledBeforeStart != id)
            worker = Thread.currentThread()
          }
          val channel = Channel(context)
          val loader = WorkspaceDelivery.load(context, appContext.currentActivity, mode == "prepare")
          val engine = synchronized(lock) { activeEngine } ?: channel.newEngine(loader).also {
            synchronized(lock) { activeEngine = it }
          }
          WorkspaceFiles(channel.root, channel.hosts).use { files ->
            val value = files.run(engine, mode, JSONObject(installation), operation?.let { JSONObject(it) })
            reusable = files.canResume()
            toBridge(value)
          }
        }
        val interrupted = synchronized(lock) {
          worker = null
          active = null
          Thread.interrupted() || disposed
        }
        if (result.isFailure || !reusable || interrupted || lowMemory()) discardEngine()
        result.fold({ promise.resolve(it) }, {
          promise.reject("ERR_WORKSPACE_OPERATION", "Workspace operation failed", null)
        })
      }
    }
  }
}
