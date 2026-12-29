import httpx
import pytest

from cosgallery.app import create_app
from cosgallery.config import Settings
from cosgallery.services import AppContext, ImageService


@pytest.mark.asyncio
async def test_video_proxy_range_and_referer():
    seen = []
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(dict(request.headers))
        return httpx.Response(
            206,
            headers={
                'Content-Type': 'video/mp4; charset=binary',
                'Content-Range': 'bytes 0-15/100',
                'Content-Length': '16',
                'Accept-Ranges': 'bytes',
            },
            content=b'0123456789abcdef',
        )
    app = create_app()
    svc = ImageService(Settings.load(), transport=httpx.MockTransport(handler))
    real_ctx = AppContext(Settings.load())
    real_ctx.images = svc
    app.state.ctx = real_ctx
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://t') as client:
        r = await client.get('/api/video', params={'url': 'https://qchannelvideo.photo.qq.com/a.mp4?dis_k=x&dis_t=1'}, headers={'Range': 'bytes=0-15'})
        assert r.status_code == 206, r.text
        assert r.headers['content-type'].startswith('video/mp4')
        assert r.headers['content-range'] == 'bytes 0-15/100'
        assert r.headers['cache-control'] == 'private, max-age=60'
        assert r.content == b'0123456789abcdef'
        assert 'referer' not in {k.lower() for k in seen[0]}
        assert seen[0]['range'] == 'bytes=0-15'
        r2 = await client.get('/api/video', params={'url': 'https://evil.example.com/a.mp4'})
        assert r2.status_code == 400
    await real_ctx.stop()
