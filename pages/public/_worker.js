export default {
  fetch(request, env) {
    return env.SPONSR_WORKER.fetch(request);
  },
};
