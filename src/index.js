export default {
  fetch() {
    return new Response('This proxy has been disabled.', {
      status: 410,
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; charset=utf-8',
      },
    });
  },
};
