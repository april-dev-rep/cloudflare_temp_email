/** 将只读凭证放入 URL 片段，浏览器访问页面时不会将它写入 HTTP 请求地址。 */
export function inboxUrl(token) {
    const url = new URL('/inbox/', window.location.origin);
    url.hash = new URLSearchParams({ token }).toString();
    return url.href;
}
