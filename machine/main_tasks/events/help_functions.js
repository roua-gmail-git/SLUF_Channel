const { wrap_qkd_message } = require('./event_utils');

function sendReplierToReplier(message, Requesters_log, path, eventEmitter, requesterID, qkdSecurity) {
  Requesters_log.forEach((requester) => {
    if (requester.replier_name !== requesterID) {
      const wireMessage = wrap_qkd_message(qkdSecurity, requester.replier_name, message);
      requester.send_requests(path, wireMessage, eventEmitter, { remoteId: requester.replier_name });
    }
  });
}

function sendReq(message, Requesters_log, path, eventEmitter) {
  Requesters_log.forEach((requester) => {
    requester.send_requests(path, message, eventEmitter);
  });
}

function sendGETLargeData(Requesters_log, path, clientOFlargeData, fileName, largeDataPort, endId, receiveOptions) {
  const targets = [];
  Requesters_log.forEach((requester) => {
    const targetPort = requester.largeDataPort ?? largeDataPort;
    targets.push(requester.replierIP + ':' + targetPort);
	    clientOFlargeData.send_getlargeData(
	      requester.replierIP,
	      targetPort,
	      path,
		      fileName + requester.replier_name,
		      endId,
		      fileName,
		      requester.replier_name,
		      receiveOptions
		    );
  });
  return targets;
}

function continueTOappend(boolResult, msg, trueFunction, file, name) {
  if (boolResult === true) {
    file.append_to_file(msg, trueFunction, name);
  }
}

module.exports = {
  sendReq,
  continueTOappend,
  sendGETLargeData,
  sendReplierToReplier
};
