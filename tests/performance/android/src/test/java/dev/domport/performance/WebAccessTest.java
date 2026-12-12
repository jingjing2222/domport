package dev.domport.performance;

import java.net.URI;
import static dev.domport.performance.WebAccess.Decision.*;
import static dev.domport.performance.WebAccess.decide;

public final class WebAccessTest {
    public static void main(String[] args) {
        URI remote = URI.create("https://127.0.0.1:43445");
        String local = "https://sample.test";
        String icon = "/favicon.ico";
        assert decide(null,false,local + icon,"GET",false) == EMPTY_ICON;
        assert decide(null,false,local + icon,"GET",true) == BLOCK;
        assert decide(null,false,local + icon,"POST",false) == BLOCK;
        assert decide(null,false,local + icon + "?v=2","GET",false) == BLOCK;
        assert decide(null,false,local + "/logo","GET",false) == BLOCK;
        assert decide(null,false,local + ".invalid" + icon,"GET",false) == BLOCK;
        assert decide(null,false,remote + icon,"GET",false) == BLOCK;
        assert decide(null,false,"data:image/png;base64,AA==","GET",false) == LOAD;
        assert decide(remote,false,remote + icon,"GET",false) == EMPTY_ICON;
        assert decide(remote,true,remote + icon,"GET",false) == LOAD;
        assert decide(remote,false,remote + icon + "?a","GET",false) == LOAD;
        assert decide(remote,false,remote + "/js/app.js","GET",false) == LOAD;
        assert decide(remote,false,remote + "@example.invalid/a","GET",false) == BLOCK;
        assert decide(remote,false,"https://127.0.0.1:43446" + icon,"GET",false) == BLOCK;
        assert decide(remote,false,local + icon,"GET",false) == BLOCK;
        assert decide(remote,false,"file:///tmp/app","GET",false) == BLOCK;
    }
}
