import { editorPosts } from "../../../utils/editorPosts.js";

export function getStaticPaths() {
    return editorPosts.filter(post => post.photo).map(post => ({
        params: { id: post.id }, props: { photo: post.photo }
    }));
}

export function GET({ props }: { props: { photo: string } }) {
    return new Response(Uint8Array.from(Buffer.from(props.photo, "base64")), {
        headers: { "Content-Type": "image/jpeg" }
    });
}
