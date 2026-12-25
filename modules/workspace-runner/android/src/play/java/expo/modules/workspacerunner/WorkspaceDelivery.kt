package expo.modules.workspacerunner

import android.app.Activity
import android.content.Context
import com.google.android.play.core.splitcompat.SplitCompat
import com.google.android.play.core.splitinstall.SplitInstallManagerFactory
import com.google.android.play.core.splitinstall.SplitInstallRequest
import com.google.android.play.core.splitinstall.SplitInstallStateUpdatedListener
import com.google.android.play.core.splitinstall.model.SplitInstallSessionStatus
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import com.google.android.play.core.splitinstall.SplitInstallSessionState

internal object WorkspaceDelivery {
  private const val FEATURE = "workspaceengine"

  fun available(): Boolean = true

  /** Runs only on the operation thread. Never initiate a download on an offline reopen. */
  fun load(context: Context, activity: Activity?, install: Boolean): ClassLoader {
    val app = context.applicationContext
    check(SplitCompat.install(app))
    val manager = SplitInstallManagerFactory.create(app)
    if (FEATURE !in manager.installedModules) {
      check(install)
      val updates = LinkedBlockingQueue<SplitInstallSessionState>()
      val listener = SplitInstallStateUpdatedListener { state ->
        if (FEATURE in state.moduleNames()) updates.offer(state)
      }
      manager.registerListener(listener)
      var session: Int? = null
      try {
        val request = SplitInstallRequest.newBuilder().addModule(FEATURE).build()
        val task = manager.startInstall(request)
        try {
          session = com.google.android.gms.tasks.Tasks.await(task)
        } catch (error: InterruptedException) {
          task.addOnSuccessListener { manager.cancelInstall(it) }
          throw error
        }
        if (session != 0) {
          while (true) {
            val state = updates.poll(30, TimeUnit.MINUTES) ?: error("Delivery timeout")
            if (state.sessionId() != session) continue
            when (state.status()) {
              SplitInstallSessionStatus.INSTALLED -> break
              SplitInstallSessionStatus.REQUIRES_USER_CONFIRMATION -> {
                val foreground = checkNotNull(activity)
                foreground.runOnUiThread {
                  manager.startConfirmationDialogForResult(state, foreground, 6017)
                }
              }
              SplitInstallSessionStatus.CANCELED, SplitInstallSessionStatus.FAILED -> error("Delivery failed")
            }
          }
        }
      } catch (failure: Exception) {
        session?.let { manager.cancelInstall(it) }
        throw failure
      } finally {
        manager.unregisterListener(listener)
      }
      check(SplitCompat.install(app))
    }
    return app.classLoader
  }
}
