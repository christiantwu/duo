package local.todo.widget;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

/**
 * Background work. One job refreshes the widgets about every 15 minutes (the shortest Android
 * allows). A second is set only while changes are waiting to be sent: Android runs it as soon as
 * the phone has a connection, and it keeps trying, further and further apart, until they are sent.
 */
public class RefreshJob extends JobService {
    private static final int JOB_REFRESH = 1;
    private static final int JOB_SEND = 2;
    private static final long PERIOD_MS = 15 * 60 * 1000L;

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null || scheduler.getPendingJob(JOB_REFRESH) != null) return;
        scheduler.schedule(new JobInfo.Builder(JOB_REFRESH, new ComponentName(context, RefreshJob.class))
                .setPeriodic(PERIOD_MS)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .build());
    }

    static void retryWhenConnected(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null || scheduler.getPendingJob(JOB_SEND) != null) return;
        scheduler.schedule(new JobInfo.Builder(JOB_SEND, new ComponentName(context, RefreshJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setMinimumLatency(30 * 1000L)
                .setBackoffCriteria(60 * 1000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                .setPersisted(false)
                .build());
    }

    static void cancel(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler != null) scheduler.cancel(JOB_REFRESH);
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        new Thread(() -> {
            Core.sync(getApplicationContext());
            // The sending job asks to be run again for as long as something is still waiting.
            jobFinished(params, params.getJobId() == JOB_SEND && Core.waiting(getApplicationContext()) > 0);
        }).start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return params.getJobId() == JOB_SEND && Core.waiting(getApplicationContext()) > 0;
    }
}
