const provider = location.protocol + '//frames.example-lw.test:' + location.port;
document.getElementById('fn').src = provider + '/pay-number.html';
document.getElementById('fe').src = provider + '/pay-exp.html';
document.getElementById('fc').src = provider + '/pay-cvc.html';
