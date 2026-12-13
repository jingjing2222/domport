#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "surface.h"

#define INPUT(s) ((DpBytes){(const uint8_t *)(s), sizeof(s)-1})
#define SAMPLE "한글 한 Welcome to Domport 👨‍👩‍👧‍👦! 한글 12345 가나다 영어 English."

static const uint8_t *take(DpBytes *in, size_t n) {
    assert(n<=in->len);
    const uint8_t *part=in->data;
    in->data+=n;
    in->len-=n;
    return part;
}

static uint32_t word(DpBytes *in) {
    uint32_t n;
    memcpy(&n,take(in,4),4);
    return n;
}

/* Read the first transaction independently on the two little-endian hosts.
 * Verify that the native measurement actually reaches the mounted text. */
static void check_mount(DpBuffer batch, int typography) {
    DpBytes bytes={batch.data,batch.len};
    assert(memcmp(take(&bytes,4), typography == 2 ? "DPM3" : typography ? "DPM2" : "DPM1",4)==0);
    uint32_t count=word(&bytes);
    take(&bytes,32);
    int found=0;
    for (uint32_t i=0; i<count; i++) {
        uint8_t op=*take(&bytes,1);
        take(&bytes,8);
        if (op==2) {
            take(&bytes,12);
            continue;
        }
        assert(op==1 || op==3);
        uint8_t kind=op==1 ? *take(&bytes,1) : 0;
        uint8_t fields=*take(&bytes,1);
        assert((fields & ~(typography ? 0xa7 : 7)) == 0);
        float frame[4]={0};
        if (fields & 1) memcpy(frame,take(&bytes,16),16);
        if (fields & 2) take(&bytes,4);
        if (fields & 4) {
            uint32_t n=word(&bytes);
            const uint8_t *text=take(&bytes,n);
            if (kind==2 && n==sizeof(SAMPLE)-1 && memcmp(text,SAMPLE,n)==0) {
                assert(frame[2]==320.f && frame[3]>31.f);
                assert((fields & 0xa0)==(typography ? 0xa0 : 0));
                found++;
            }
        }
        if (fields & 32) {
            assert(kind==2 && word(&bytes)==0 && word(&bytes)==0);
            float size;
            memcpy(&size,take(&bytes,4),4);
            assert(size==31.f);
            assert(word(&bytes)==9 && memcmp(take(&bytes,9),"monospace",9)==0);
            const uint8_t *style=take(&bytes,3);
            assert(style[0]==0x8a && style[1]==2 && style[2]==1);
            if (typography == 2) {
                assert(*take(&bytes,1)==2);
                assert(memcmp(take(&bytes,2),"ko",2)==0);
            }
        }
        if (fields & 128) assert(word(&bytes)==0x000000ff);
    }
    assert(bytes.len==0 && found==1);
}

int dp_test_text_surface(DpHandle handle, int typography) {
    const char html[] = "<!doctype html><html lang=ko>"
        "<style>body{font-size:18px;font-family:monospace;--measure:80px}"
        "#p{width:var(--measure);font-weight:650;font-style:italic}</style>"
        "<body><div id=p>"
        SAMPLE "</div>"
        "<script>let p = document.getElementById('p');"
        "if(p.offsetWidth!==80) throw Error('computed style');"
        "let narrow = p.offsetHeight; p.style.width='320px'; let wide=p.offsetHeight;"
        "if (!(narrow > wide && wide > 0)) throw Error('native wrapping');"
        "p.style.fontSize='31px'; if (!(p.offsetHeight>wide)) throw Error('font change');"
        "</script></body></html>";
    const char failing[] = "throw Error('provisional document')";
    uint64_t generation = 0;
    for (int i=0; i<2; i++) {
        DpStatus s = dp_load(handle, DP_HTML, INPUT(html), INPUT("https://text.test/"), &generation);
        if (s != DP_OK) { fprintf(stderr, "text load failed %d\n",s); return 1; }
        DpBuffer batch = {0};
        assert((typography == 2 ? dp_flush_with_language(handle, &batch) :
                typography ? dp_flush_with_typography(handle, &batch) : dp_flush(handle, &batch))==DP_OK);
        check_mount(batch, typography);
        assert(dp_ack(handle,generation,1,1)==DP_OK);
        assert(dp_release_buffer(batch.token)==DP_OK);
        assert(dp_load(handle,DP_SCRIPT,INPUT(failing),INPUT(""),&generation)==DP_SCRIPT_ERROR);
    }
    assert(dp_close(handle)==DP_OK);
    printf("PASS live surface DPM%d, two HTML replacements, synchronous width and font reads, failed provisional script, mount and ACK\n",typography+1);
    return 0;
}
#ifdef __ANDROID__
#include "domport_text_android.h"
JNIEXPORT jint JNICALL Java_dev_domport_TextProbe_surface(JNIEnv *env,jclass cls) {
    (void)cls;
    for (int mode=0; mode<=2; mode++) {
        DpHandle handle=0;
        assert(dp_create(91+mode,(DpViewport){360,780,3},&handle)==DP_OK);
        assert(dp_register_android_text(env,handle)==DP_OK);
        if (dp_test_text_surface(handle,mode)!=0) return 1;
    }
    return 0;
}
#endif
