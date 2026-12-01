// NapCat 4.17.52 source fragment used for compatibility regression.
class NTQQFileApi {
  async getVideoUrlPacket(peer, fileUUID, timeout = 5e3) {
    if (this.core.apis.PacketApi.packetStatus && fileUUID) {
      const appid = new NapProtoMsg(FileId).decode(Buffer.from(fileUUID.replaceAll("-", "+").replaceAll("_", "/"), "base64")).appid;
      try {
        if (appid && appid === 1415) {
          return this.core.apis.PacketApi.pkt.operation.GetGroupVideoUrl(+peer, {
            fileUuid: fileUUID,
            storeId: 1,
            uploadTime: 0,
            ttl: 0,
            subType: 0
          }, timeout);
        } else if (fileUUID) {
          return this.core.apis.PacketApi.pkt.operation.GetVideoUrl(peer, {
            fileUuid: fileUUID,
            storeId: 1,
            uploadTime: 0,
            ttl: 0,
            subType: 0
          }, timeout);
        }
      } catch (error) {
        this.context.logger.logError("获取文件URL失败", error.message);
      }
    }
    throw new Error("packet cant get video url");
  }
  async copyFile() {}
}
async function resourceFn() {
  return await this.core.apis.FileApi.getVideoUrlPacket(msg.peerUid, element.fileUuid, 1500);
}
