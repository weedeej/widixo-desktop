import '@widixo/core/ui/runtime'
if ('CutlineAndroid' in window || document.querySelector('meta[name="cutline-platform"][content="web"]'))
  void import('@widixo/companion/connect')
else void import('@widixo/core/ui/main')
