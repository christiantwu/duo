package local.todo.widget;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Talks to the todo list on the tailnet. Short timeouts: a widget must never hang. */
final class Api {
    private static final int TIMEOUT_MS = 6000;

    private Api() {}

    /** The list was reached and said no. Different from not reaching it: trying again will not help. */
    static final class Refused extends IOException {
        final int status;

        Refused(int status) {
            super("the list answered " + status);
            this.status = status;
        }
    }

    static String get(String path) throws IOException {
        return call("GET", path, null);
    }

    static String send(String method, String path, String jsonBody) throws IOException {
        return call(method, path, jsonBody);
    }

    private static String call(String method, String path, String jsonBody) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(BuildConfig.TODO_URL + path).openConnection();
        try {
            connection.setRequestMethod(method);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Accept", "application/json");
            if (jsonBody != null) {
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            String body = stream == null ? "" : read(stream);
            if (status >= 400) throw new Refused(status);
            return body;
        } finally {
            connection.disconnect();
        }
    }

    private static String read(InputStream stream) throws IOException {
        try (InputStream in = stream) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int n;
            while ((n = in.read(buffer)) != -1) out.write(buffer, 0, n);
            return out.toString("UTF-8");
        }
    }
}
