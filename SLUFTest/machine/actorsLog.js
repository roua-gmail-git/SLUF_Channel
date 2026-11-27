const fs = require('fs')
const path = require('path')

let largeDataPortsByMachineId

function createRequestersLog(metadataFile_log, myID, create_public_key, Requester, defaultLargeDataPort){
    var myDataActor= metadataFile_log.find(item => item.ID === myID)
    var myPublic_key=create_public_key(myDataActor.PublicKey)
    let ReQ_array =[]
    for (let i=0 ; i< metadataFile_log.length; i++){
        if(metadataFile_log[i].ID != myID ){
            let replier_publickey=create_public_key(metadataFile_log[i].PublicKey)
            const requester = new Requester(
                metadataFile_log[i].IP,
                metadataFile_log[i].ID,
                metadataFile_log[i].Port,
                replier_publickey,
                myPublic_key
            )
            requester.largeDataPort = resolveLargeDataPort(metadataFile_log[i], defaultLargeDataPort)
            ReQ_array.push(requester)

        }
    }
    return ReQ_array


}

function resolveLargeDataPort(dataActor, defaultLargeDataPort) {
    const configuredPort = resolveLargeDataPortFromConfig(dataActor?.ID)
    if (Number.isInteger(configuredPort) && configuredPort > 0) {
        return configuredPort
    }

    const fallbackPort = Number(dataActor?.LargeDataPort ?? dataActor?.largeDataPort ?? defaultLargeDataPort)
    if (Number.isInteger(fallbackPort) && fallbackPort > 0) {
        return fallbackPort
    }

    return defaultLargeDataPort
}

function resolveLargeDataPortFromConfig(machineID) {
    const portsByMachineId = loadLargeDataPortsByMachineId()
    return portsByMachineId.get(String(machineID ?? ''))
}

function loadLargeDataPortsByMachineId() {
    if (largeDataPortsByMachineId != undefined) {
        return largeDataPortsByMachineId
    }

    largeDataPortsByMachineId = new Map()
    const machineDir = __dirname
    fs.readdirSync(machineDir)
        .filter((fileName) => /^ConfigFile\d+\.json$/.test(fileName))
        .forEach((fileName) => {
            try {
                const config = JSON.parse(fs.readFileSync(path.join(machineDir, fileName), 'utf8'))
                const machineID = String(config.myID ?? '')
                const port = Number(config.largeDataPort)
                if (machineID.length > 0 && Number.isInteger(port) && port > 0) {
                    largeDataPortsByMachineId.set(machineID, port)
                }
            } catch (error) {
                return
            }
        })

    return largeDataPortsByMachineId
}

function create_machineIDS(metadataFile_log){
    let array=[]
    for(let i=0 ; i< metadataFile_log.length ; i++){
        array.push(metadataFile_log[i].ID)
    }
    return array
}

module.exports= {createRequestersLog,create_machineIDS}
